import { Body, Headers, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common"
import { availabilityQuery, createBlockInput, createBookingInput, listBookingsQuery } from "@pms/contracts"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

  /**
   * Seeded defect D2 (TASKS.md, hidden test #9):
   * the body is parsed for *shape* only. checkOut <= checkIn, past dates,
   * zero-night stays and the booking horizon are all accepted here and only
   * fail later inside Postgres — as a 500.
   */
  @Post("bookings")
  async create(@Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = createBookingInput.parse(body)
    return this.bookings.createBooking(input,key)
  }

  /** Seeded gap (#11–#13): front-desk actions are not implemented. */
  @Post("bookings/:id/:action")
  async action(@Param("id") _id: string, @Param("action") action: string) {
    return this.bookings.action(_id,action)
  }

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
  async createBlock(@Body() _body: unknown) {
    return this.bookings.createBlock(createBlockInput.parse(_body))
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}
