import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, desc, eq, inArray, sql, or, lte } from "drizzle-orm"
import { MAX_STAY_NIGHTS, MAX_BOOKING_HORIZON_DAYS, HOLD_TTL_MINUTES, type CreateBookingInput, type BookingStatus, type CreateBlockInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  idempotencyKeys,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { addDays, nightsBetween, overlaps, todayIn, allowedTransitions } from "@pms/domain"
import { occupyingStatuses } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name)

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  // All inventory writers acquire the same transaction-scoped lock before reading.
  async locked<T>(fn: (service: BookingService) => Promise<T>): Promise<T> {
    return this.db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(724001)`)
      return fn(new BookingService(tx as unknown as Database))
    })
  }

  async expireHolds() {
    const expired = await this.db.update(bookings).set({status: "cancelled", updatedAt: new Date(), version: sql`${bookings.version}+1`})
      .where(and(eq(bookings.status,"hold"),lte(bookings.holdExpiresAt,new Date()))).returning()
    for (const b of expired) await this.db.insert(bookingEvents).values({bookingId:b.id,propertyId:b.propertyId,type:"cancelled",actor:"system",payload:{reason:"expired_hold"}})
  }

  async createBooking(input: CreateBookingInput, key?: string) {
    return this.locked(async service => {
      if (key) {
        if (key.length > 200) throw new DomainError("validation_error","Idempotency key too long",422)
        const existing = await service.db.query.idempotencyKeys.findFirst({where:eq(idempotencyKeys.key,key)})
        if (existing) return existing.responseBody
      }
      await service.expireHolds()
      const result = await service.createInternal(input)
      if (key) await service.db.insert(idempotencyKeys).values({key,scope:"booking",requestHash:"",responseStatus:201,responseBody:result})
      return result
    })
  }

  async createInternal(input: CreateBookingInput, channelOverride?: string, externalRef?: string) {
    const property = await this.property()
    const today = todayIn(property.timezone)
    const valid = (d:string) => { const t = new Date(d+"T00:00:00Z"); return Number.isFinite(t.getTime()) && t.toISOString().slice(0,10) === d }
    const nights = nightsBetween(input.checkIn,input.checkOut)
    const errors = []
    if (!valid(input.checkIn) || input.checkIn < today || input.checkIn > addDays(today,MAX_BOOKING_HORIZON_DAYS)) errors.push({path:"checkIn",message:"Invalid check-in or outside booking horizon"})
    if (!valid(input.checkOut) || !(nights > 0 && nights <= MAX_STAY_NIGHTS)) errors.push({path:"checkOut",message:"Stay must be 1–30 nights"})
    if (errors.length) throw new DomainError("validation_error","Invalid dates",422,errors)
    const type = await this.db.query.roomTypes.findFirst({where:and(eq(roomTypes.id,input.roomTypeId),eq(roomTypes.propertyId,property.id))})
    if (!type) throw new DomainError("not_found","Room type not found",404)
    const channelCode = channelOverride ?? (input.source === "walkin" ? "walkin" : "direct")
    const channel = await this.channel(channelCode)
    if (!channel) throw new DomainError("channel_unknown", "Channel not configured", 500)

    const conditions = []
    if (input.guest.email) conditions.push(sql`lower(${guests.email}) = ${input.guest.email.toLowerCase()}`)
    if (input.guest.phone) conditions.push(eq(guests.phone,input.guest.phone))
    let guest = conditions.length ? await this.db.query.guests.findFirst({where:or(...conditions)}) : undefined
    if (!guest) [guest] = await this.db.insert(guests).values({name:input.guest.name,email:input.guest.email ?? null,phone:input.guest.phone ?? null}).returning()
    const room = await this.findFreeRoom(property.id, input.roomTypeId, input.checkIn, input.checkOut)
    if (!room) {
      throw new DomainError(channelOverride ? "sold_out" : "room_unavailable", "No room of that category is free for those dates", 409)
    }

    const holdExpiresAt = input.hold
      ? new Date(Date.now() + HOLD_TTL_MINUTES * 60_000)
      : null

    const [booking] = await this.db
      .insert(bookings)
      .values({
        propertyId: property.id,
        roomId: room.id,
        roomTypeId: input.roomTypeId,
        guestId: guest!.id,
        channelId: channel.id,
        externalRef,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        status: input.hold ? "hold" : "confirmed",
        adults: input.adults,
        children: input.children,
        rateCents: (type?.baseRateCents ?? 0) * nightsBetween(input.checkIn, input.checkOut),
        currency: property.currency,
        holdExpiresAt,
        notes: input.notes ?? null,
      })
      .returning()

    await this.db.insert(bookingEvents).values({
      bookingId: booking!.id,
      propertyId: property.id,
      type: "created",
      actor: input.source === "walkin" ? "front-desk" : "channel",
      payload: { status: booking!.status, roomId: room.id },
    })

    return this.getById(booking!.id)
  }

  async action(id:string, action:string) {
    const result = await this.locked(async service => {
      await service.expireHolds()
      const b = await service.db.query.bookings.findFirst({where:eq(bookings.id,id)})
      if (!b) throw new DomainError("not_found","Booking not found",404)
      const target = ({confirm:"confirmed",cancel:"cancelled","check-in":"checked_in","check-out":"checked_out","no-show":"no_show"} as Record<string,BookingStatus>)[action]
      const allowed = allowedTransitions[b.status as BookingStatus] ?? []
      if (target === b.status) return service.getById(id)
      if (!target || !allowed.includes(target)) return new DomainError("invalid_transition","Transition not allowed",409,{allowedTransitions:allowed})
      await service.transition(b,target,"front-desk")
      return service.getById(id)
    })
    if (result instanceof DomainError) throw result
    return result
  }

  async transition(b:typeof bookings.$inferSelect,target:BookingStatus,actor:string) {
    await this.db.update(bookings).set({status:target,updatedAt:new Date(),version:sql`${bookings.version}+1`,holdExpiresAt:null}).where(eq(bookings.id,b.id))
    await this.db.insert(bookingEvents).values({bookingId:b.id,propertyId:b.propertyId,type:target,actor,payload:{from:b.status,to:target}})
  }

  async createBlock(input:CreateBlockInput) {
    return this.locked(async service => {
      await service.expireHolds()
      const property = await service.property()
      const room = await service.db.query.rooms.findFirst({where:and(eq(rooms.id,input.roomId),eq(rooms.propertyId,property.id))})
      if (!room) throw new DomainError("not_found","Room not found",404)
      if (!(input.startsOn < input.endsOn)) throw new DomainError("validation_error","Invalid block dates",422)
      const stays = await service.db.select().from(bookings).where(and(eq(bookings.roomId,room.id),inArray(bookings.status,occupyingStatuses)))
      const blocks = await service.db.select().from(roomBlocks).where(eq(roomBlocks.roomId,room.id))
      const range = {from:input.startsOn,to:input.endsOn}
      if (stays.some(b=>overlaps(range,{from:b.checkIn,to:b.checkOut})) || blocks.some(b=>overlaps(range,{from:b.startsOn,to:b.endsOn}))) throw new DomainError("room_unavailable","Room occupied or blocked",409)
      const [block] = await service.db.insert(roomBlocks).values(input).returning()
      return block
    })
  }

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []
    if (filters.status) where.push(eq(bookings.status, filters.status))
    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({ ...r.booking, guestName: r.guestName, roomNumber: r.roomNumber, roomTypeCode: r.roomTypeCode, channelCode: r.channelCode }))
  }

  async getById(id: string) {
    const [row] = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  /** Naive: fetch candidates, filter in memory with the (buggy) domain overlaps(). */
  async findFreeRoom(
    propertyId: number,
    roomTypeId: number,
    checkIn: string,
    checkOut: string,
    excludeId?: string,
  ) {
    const candidates = await this.db
      .select()
      .from(rooms)
      .where(
        and(
          eq(rooms.propertyId, propertyId),
          eq(rooms.roomTypeId, roomTypeId),
          eq(rooms.status, "in_service"),
        ),
      )
    if (candidates.length === 0) return null

    const ids = candidates.map((c) => c.id)
    const [stays, blocks] = await Promise.all([
      this.db
        .select({ id: bookings.id, roomId: bookings.roomId, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
        .from(bookings)
        .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses))),
      this.db
        .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
        .from(roomBlocks)
        .where(inArray(roomBlocks.roomId, ids)),
    ])

    const wanted = { from: checkIn, to: checkOut }
    return (
      candidates.find((room) => {
        const clash =
          stays.some((s) => s.id !== excludeId && s.roomId === room.id && overlaps(wanted, { from: s.checkIn, to: s.checkOut })) ||
          blocks.some((b) => b.roomId === room.id && overlaps(wanted, { from: b.startsOn, to: b.endsOn }))
        return !clash
      }) ?? null
    )
  }

  private async property() {
    const [row] = await this.db.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  private async channel(code: string) {
    const [row] = await this.db.select().from(channels).where(eq(channels.code, code))
    return row ?? null
  }

  /** Exposed for the future state-machine work; unused by the base UI for now. */
  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}
