import { Inject, Injectable } from "@nestjs/common"
import { and, eq, inArray, sql } from "drizzle-orm"
import { addDays, eachNight, overlaps } from "@pms/domain"
import type { Database } from "@pms/db"
import { bookings, roomBlocks, rooms } from "@pms/db"
import { occupyingStatuses } from "@pms/domain"
import { DRIZZLE } from "../db.module"

export interface DayAvailability {
  date: string
  total: number
  available: number
}

@Injectable()
export class AvailabilityService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async forRange(roomTypeId: number, from: string, to: string): Promise<DayAvailability[]> {
    return this.db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(724001)`)
    const candidates = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(and(eq(rooms.roomTypeId, roomTypeId), eq(rooms.status, "in_service")))

    const ids = candidates.map((c) => c.id)
    if (ids.length === 0) return []

    const [stays, blocks] = await Promise.all([
      tx
        .select({
          roomId: bookings.roomId,
          checkIn: bookings.checkIn,
          checkOut: bookings.checkOut,
          status: bookings.status,
          holdExpiresAt: bookings.holdExpiresAt,
        })
        .from(bookings)
        .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses))),
      tx
        .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
        .from(roomBlocks)
        .where(inArray(roomBlocks.roomId, ids)),
    ])

    const now = new Date()

    return eachNight(from, to).map((night) => {
      const day = { from: night, to: addDays(night, 1) }
      // A room is unavailable if it is either occupied or blocked. Count rooms,
      // not reservations: a room with both must only be subtracted once, and an
      // expired hold must not hold anything.
      const busy = new Set<number>()

      for (const stay of stays) {
        if (stay.roomId === null) continue
        if (stay.status === "hold" && stay.holdExpiresAt && stay.holdExpiresAt <= now) continue
        if (overlaps(day, { from: stay.checkIn, to: stay.checkOut })) busy.add(stay.roomId)
      }
      for (const block of blocks) {
        if (overlaps(day, { from: block.startsOn, to: block.endsOn })) busy.add(block.roomId)
      }

      return {
        date: night,
        total: ids.length,
        available: Math.max(0, ids.length - busy.size),
      }
    })
    })
  }
}
