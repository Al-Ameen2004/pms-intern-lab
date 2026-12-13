import "reflect-metadata"
import "./load-env"
import { Logger } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { AppModule } from "./app.module"
import { DomainExceptionFilter } from "./common/domain-exception.filter"

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: { level: process.env.LOG_LEVEL ?? "info" } }),
    { rawBody: true },
  )

  app.enableCors({
    origin: (process.env.WEB_ORIGINS ?? "http://localhost:5174")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
    credentials: true,
  })

  app.useGlobalFilters(new DomainExceptionFilter())
  app.enableShutdownHooks()

  const port = Number(process.env.PORT ?? 4000)
  await app.listen({ port, host: "0.0.0.0" })
  Logger.log(`PMS lab API on http://localhost:${port}`, "Bootstrap")
}

bootstrap().catch((error) => {
  console.error(error)
  process.exit(1)
})
