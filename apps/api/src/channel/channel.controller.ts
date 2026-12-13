import { Body, Controller, Headers, Param, Post, Inject, Req, Res } from "@nestjs/common"
import type { FastifyRequest, FastifyReply } from "fastify"
import { channelEvent, MAX_STAY_NIGHTS, MAX_BOOKING_HORIZON_DAYS, type ChannelEvent } from "@pms/contracts"
import { and, eq, sql } from "drizzle-orm"
import { bookings, channels, channelEvents, roomTypes, properties, bookingEvents, type Database } from "@pms/db"
import { DRIZZLE } from "../db.module"
import { BookingService } from "../bookings/booking.service"
import { verifySignature } from "../common/signature"
import { todayIn, addDays, nightsBetween } from "@pms/domain"
import { DomainError } from "../common/domain-error"

@Controller("webhooks")
export class ChannelController {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}
  @Post("channel/:code")
  async inbound(@Param("code") code:string,@Body() body:unknown,@Headers() headers:Record<string,string>,@Req() req:FastifyRequest & {rawBody?:Buffer},@Res() reply:FastifyReply) {
    const timestamp = headers["x-channel-timestamp"]
    if (!timestamp || !verifySignature(process.env.CHANNEL_WEBHOOK_SECRET ?? "dev-shared-secret",timestamp,req.rawBody?.toString() ?? JSON.stringify(body),headers["x-channel-signature"])) return reply.status(401).send({error:"invalid_signature"})
    const event = channelEvent.parse(body)
    try {
      const result = await this.db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(724001)`)
        const service = new BookingService(tx as unknown as Database)
        const channel = await tx.query.channels.findFirst({where:eq(channels.code,code)})
        if (!channel) throw new DomainError("not_found","Unknown channel",404)
        const [record] = await tx.insert(channelEvents).values({channelId:channel.id,eventId:event.event_id,eventType:event.event_type,payload:event}).onConflictDoNothing().returning()
        if (!record) return "duplicate"
        await service.expireHolds()
        const apply = async (e:ChannelEvent):Promise<string> => {
          const b = await tx.query.bookings.findFirst({where:and(eq(bookings.channelId,channel.id),eq(bookings.externalRef,e.payload.external_ref))})
          if (e.event_type === "reservation.created") {
            if (b) return "ignored"
            const property = await tx.query.properties.findFirst()
            if (!property) throw new DomainError("not_found","Property missing",404)
            const type = await tx.query.roomTypes.findFirst({where:and(eq(roomTypes.propertyId,property.id),eq(roomTypes.code,e.payload.room_type_code))})
            if (!type) throw new DomainError("not_found","Room type missing",404)
            await service.createInternal({roomTypeId:type.id,checkIn:e.payload.check_in,checkOut:e.payload.check_out,source:"channel",guest:e.payload.guest,adults:e.payload.adults??1,children:e.payload.children??0,hold:e.payload.hold??false},code,e.payload.external_ref)
            return "applied"
          }
          if (!b) return "parked"
          if (!["hold","confirmed"].includes(b.status)) return "ignored"
          if (e.event_type === "reservation.cancelled") { await service.transition(b,"cancelled","channel"); return "applied" }
          const property = await tx.query.properties.findFirst({where:eq(properties.id,b.propertyId)})
          if (!property) throw new DomainError("not_found","Property missing",404)
          const type = await tx.query.roomTypes.findFirst({where:and(eq(roomTypes.propertyId,b.propertyId),eq(roomTypes.code,e.payload.room_type_code))})
          if (!type) throw new DomainError("not_found","Room type missing",404)
          const from = e.payload.check_in, to = e.payload.check_out
          const today = todayIn(property.timezone), nights = nightsBetween(from,to)
          const valid = (d:string) => {const t = new Date(d+"T00:00:00Z"); return Number.isFinite(t.getTime()) && t.toISOString().slice(0,10) === d}
          if (!valid(from) || !valid(to) || from < today || from > addDays(today,MAX_BOOKING_HORIZON_DAYS) || !(nights > 0 && nights <= MAX_STAY_NIGHTS)) throw new DomainError("validation_error","Invalid dates",422)
          const room = await service.findFreeRoom(b.propertyId,type.id,from,to,b.id)
          if (!room) throw new DomainError("sold_out","No free room",409)
          await tx.update(bookings).set({roomId:room.id,roomTypeId:type.id,checkIn:from,checkOut:to,adults:e.payload.adults??b.adults,children:e.payload.children??b.children,rateCents:type.baseRateCents*nights,updatedAt:new Date(),version:sql`${bookings.version}+1`}).where(eq(bookings.id,b.id))
          await tx.insert(bookingEvents).values({bookingId:b.id,propertyId:b.propertyId,type:"modified",actor:"channel",payload:{from:b.checkIn,to:b.checkOut,checkIn:from,checkOut:to,roomId:room.id}})
          return "applied"
        }
        const status = await apply(event)
        if (status !== "parked") await tx.update(channelEvents).set({status:"processed",processedAt:new Date()}).where(eq(channelEvents.id,record.id))
        if (event.event_type === "reservation.created" && status === "applied") {
          const pending = await tx.select().from(channelEvents).where(and(eq(channelEvents.channelId,channel.id),eq(channelEvents.status,"pending")))
          for (const row of pending.sort((a,b)=>a.id-b.id)) {
            const e = channelEvent.parse(row.payload)
            if (e.payload.external_ref !== event.payload.external_ref) continue
            const replay = await apply(e)
            if (replay !== "parked") await tx.update(channelEvents).set({status:"processed",processedAt:new Date()}).where(eq(channelEvents.id,row.id))
          }
        }
        return status
      })
      return reply.status(result === "parked" ? 202 : 200).send({status:result})
    } catch(e) {
      if (e instanceof DomainError && e.code === "sold_out") return reply.status(409).send({error:"sold_out"})
      throw e
    }
  }
}
