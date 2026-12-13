import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from "@nestjs/common"
import type { FastifyReply } from "fastify"
import { ZodError } from "zod"
import { DomainError } from "./domain-error"

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(DomainExceptionFilter.name)

  catch(exception: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>()

    if (exception instanceof ZodError) {
      return reply.status(422).send({
        error: "validation_error",
        message: "Request failed validation",
        details: exception.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      })
    }

    if (exception instanceof DomainError) {
      return reply.status(exception.status).send({
        error: exception.code,
        message: exception.message,
        details: exception.details,
      })
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const response = exception.getResponse()
      return reply.status(status).send(
        typeof response === "string"
          ? { error: "http_error", message: response }
          : { error: "http_error", ...(response as object) },
      )
    }

    const pg = exception as { code?: string; message?: string; constraint?: string }
    const cause = (exception as {cause?: {code?:string}})?.cause
    if (pg.code === "23P01" || cause?.code === "23P01") return reply.status(409).send({error:"room_unavailable",message:"Room unavailable"})
    if (["22007","22008","22P02","23514"].includes(pg.code ?? cause?.code ?? "")) return reply.status(422).send({error:"validation_error",message:"Invalid input"})
    this.logger.error(
      `unhandled ${pg.code ?? "error"} ${pg.constraint ?? ""}: ${pg.message ?? String(exception)}`,
    )

    return reply.status(500).send({
      error: "internal_error",
      message: "Unexpected server error",
    })
  }
}
