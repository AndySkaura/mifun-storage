import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { Prisma } from "@prisma/client";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { FileController } from "./modules/file/file.controller.js";
import { createFileRoutes } from "./modules/file/file.route.js";
import type { FileService } from "./modules/file/file.service.js";
import type { StatisticsService } from "./modules/statistics/statistics.service.js";
import { AppError, isAppError } from "./utils/app-error.js";

export interface BuildAppOptions {
  fileService: FileService;
  maxUploadSize: number;
  adminToken: string;
  siteUrl?: string;
  aboutEnabled?: boolean;
  statisticsService?: StatisticsService;
  logger?: boolean | FastifyBaseLogger;
}

export async function buildApp(
  options: BuildAppOptions,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });

  // 先注册限流插件，使其 onRequest 钩子先于下方鉴权钩子执行，
  // 这样管理员验证失败（401）的请求也会被计入限流。
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () =>
      Object.assign(new Error("请求过于频繁，请稍后再试"), {
        statusCode: 429,
        error: {
          code: "RATE_LIMITED",
          message: "请求过于频繁，请稍后再试",
        },
      }),
  });

  app.addHook("onRequest", async (request, reply) => {
    const requestPath = request.url.split("?", 1)[0] ?? request.url;
    if (requestPath === "/index.html") {
      // 首页统一由 / 渲染（注入 SEO 绝对地址），避免静态文件直出占位符。
      return reply.redirect("/", 301);
    }
    if (
      options.aboutEnabled === false &&
      (requestPath === "/about" ||
        requestPath === "/about.html" ||
        requestPath === "/api/statistics" ||
        requestPath === "/api/statistics/activity")
    ) {
      return reply.code(404).send({
        error: {
          code: "ROUTE_NOT_FOUND",
          message: "接口不存在",
        },
      });
    }
    if (
      !options.adminToken ||
      !request.url.startsWith("/api/") ||
      ["GET", "HEAD", "OPTIONS"].includes(request.method) ||
      isAnonymousWriteRequest(request.method, request.url)
    ) {
      return;
    }

    const authorization = request.headers.authorization;
    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    if (
      !match ||
      !secureTokenEquals(match[1]!, options.adminToken)
    ) {
      reply.header("www-authenticate", "Bearer");
      throw new AppError(
        401,
        "ADMIN_AUTH_REQUIRED",
        "需要管理员 Token 才能执行此操作",
      );
    }
  });

  await app.register(multipart, {
    limits: {
      files: 2,
      fileSize: options.maxUploadSize,
      fields: 10,
    },
    throwFileSizeLimit: true,
  });

  app.setErrorHandler(async (error, request, reply) => {
    if (isAppError(error)) {
      await reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message },
      });
      return;
    }

    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      await reply.code(404).send({
        error: { code: "FILE_NOT_FOUND", message: "文件不存在" },
      });
      return;
    }

    const standardError =
      typeof error === "object" && error !== null ? error : {};
    const candidateStatus =
      "statusCode" in standardError
        ? standardError.statusCode
        : undefined;
    const statusCode =
      typeof candidateStatus === "number" &&
      candidateStatus >= 400 &&
      candidateStatus < 500
        ? candidateStatus
        : 500;

    if (statusCode === 500) {
      request.log.error(error);
    }

    await reply.code(statusCode).send({
      error: {
        code:
          statusCode === 413
            ? "FILE_TOO_LARGE"
            : statusCode === 429
              ? "RATE_LIMITED"
              : statusCode === 500
                ? "INTERNAL_ERROR"
                : "BAD_REQUEST",
        message:
          statusCode === 413
            ? "上传文件超过允许的大小"
            : statusCode === 429
              ? "请求过于频繁，请稍后再试"
              : statusCode === 500
                ? "服务器内部错误"
                : "message" in standardError &&
                    typeof standardError.message === "string"
                  ? standardError.message
                  : "请求无效",
      },
    });
  });

  const controller = new FileController(
    options.fileService,
    (request) =>
      !options.adminToken ||
      hasValidAdminToken(
        request.headers.authorization,
        options.adminToken,
      ),
    (request) =>
      Boolean(options.adminToken) &&
      hasValidAdminToken(
        request.headers.authorization,
        options.adminToken,
      ),
  );
  app.get("/api/admin/status", async () => ({
    data: {
      required: Boolean(options.adminToken),
      aboutEnabled: options.aboutEnabled !== false,
      maxUploadSize: options.maxUploadSize,
    },
  }));
  app.post(
    "/api/admin/verify",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "5 minutes" },
      },
    },
    async (request, reply) => {
      // 该路由的限流钩子在全局鉴权钩子之后执行，因此 Token 校验改在
      // handler 内完成，保证验证失败的请求也会被限流计数。
      if (
        options.adminToken &&
        !hasValidAdminToken(
          request.headers.authorization,
          options.adminToken,
        )
      ) {
        reply.header("www-authenticate", "Bearer");
        throw new AppError(
          401,
          "ADMIN_AUTH_REQUIRED",
          "需要管理员 Token 才能执行此操作",
        );
      }
      return { data: { authenticated: true } };
    },
  );
  app.get(
    "/api/storage-locations",
    controller.listStorageLocations,
  );
  app.post(
    "/api/storage-locations",
    controller.createStorageLocation,
  );
  app.patch(
    "/api/storage-locations/:id",
    controller.updateStorageLocation,
  );
  app.post(
    "/api/storage-locations/:id/unlock",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "5 minutes",
          keyGenerator: (request: FastifyRequest) =>
            `${request.ip}:${(request.params as { id?: string }).id ?? ""}`,
        },
      },
    },
    controller.unlockStorageLocation,
  );
  app.delete(
    "/api/storage-locations/:id",
    controller.deleteStorageLocation,
  );
  app.get("/api/tags", controller.listTags);
  app.get("/api/statistics", async (request, reply) => {
    if (!options.statisticsService) {
      throw new AppError(
        503,
        "STATISTICS_UNAVAILABLE",
        "统计服务暂不可用",
      );
    }
    await reply
      .header("cache-control", "no-store")
      .send(
        await options.statisticsService.getStatistics(
          !options.adminToken ||
            hasValidAdminToken(
              request.headers.authorization,
              options.adminToken,
            ),
        ),
      );
  });
  app.get("/api/statistics/activity", async (request, reply) => {
    if (!options.statisticsService) {
      throw new AppError(
        503,
        "STATISTICS_UNAVAILABLE",
        "统计服务暂不可用",
      );
    }
    const query = request.query as { after?: string; limit?: string };
    const after = query.after ?? "0";
    if (!/^\d{1,20}$/.test(after)) {
      throw new AppError(400, "INVALID_ACTIVITY_CURSOR", "新增记录游标无效");
    }
    const limit = Number(query.limit ?? "20");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AppError(400, "INVALID_ACTIVITY_LIMIT", "新增记录数量无效");
    }
    await reply
      .header("cache-control", "no-store")
      .send(
        await options.statisticsService.getActivity(
          BigInt(after),
          limit,
          !options.adminToken ||
            hasValidAdminToken(
              request.headers.authorization,
              options.adminToken,
            ),
        ),
      );
  });
  await app.register(createFileRoutes(controller), {
    prefix: "/api/files",
  });

  app.get("/health", async () => ({ status: "ok" }));

  const indexTemplate = await readFile(
    fileURLToPath(new URL("../web/index.html", import.meta.url)),
    "utf8",
  );
  const renderIndex = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const siteUrl = resolveSiteUrl(request, options.siteUrl);
    await reply
      .type("text/html; charset=utf-8")
      .send(
        indexTemplate
          .replaceAll("__SEO_CANONICAL_URL__", `${siteUrl}/`)
          .replaceAll("__SEO_SITE_URL__", siteUrl)
          .replaceAll("__SEO_IMAGE_URL__", `${siteUrl}/icon.png`),
      );
  };
  app.get("/", renderIndex);

  const aboutTemplate = await readFile(
    fileURLToPath(new URL("../web/about.html", import.meta.url)),
    "utf8",
  );
  app.get("/about", async (request, reply) => {
    const siteUrl = resolveSiteUrl(request, options.siteUrl);
    const canonicalUrl = `${siteUrl}/about`;
    await reply
      .type("text/html; charset=utf-8")
      .send(
        aboutTemplate
          .replaceAll("__SEO_CANONICAL_URL__", canonicalUrl)
          .replaceAll("__SEO_SITE_URL__", siteUrl)
          .replaceAll("__SEO_IMAGE_URL__", `${siteUrl}/icon.png`),
      );
  });

  app.get("/robots.txt", async (request, reply) => {
    const siteUrl = resolveSiteUrl(request, options.siteUrl);
    await reply
      .type("text/plain; charset=utf-8")
      .send(
        `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${siteUrl}/sitemap.xml\n`,
      );
  });

  app.get("/sitemap.xml", async (request, reply) => {
    const siteUrl = resolveSiteUrl(request, options.siteUrl);
    const lastmod = new Date().toISOString().slice(0, 10);
    await reply
      .type("application/xml; charset=utf-8")
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
          `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
          `<url><loc>${siteUrl}/</loc><lastmod>${lastmod}</lastmod></url>` +
          (options.aboutEnabled === false
            ? ""
            : `<url><loc>${siteUrl}/about</loc><lastmod>${lastmod}</lastmod></url>`) +
          `</urlset>`,
      );
  });

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL("../web", import.meta.url)),
    // 首页由上方显式路由渲染（注入 SEO 绝对地址），静态插件只负责资源文件。
    index: false,
    wildcard: false,
  });
  await app.register(fastifyStatic, {
    root: fileURLToPath(
      new URL("../node_modules/echarts/dist", import.meta.url),
    ),
    prefix: "/vendor/",
    decorateReply: false,
    wildcard: false,
  });

  app.setNotFoundHandler(async (_request, reply) => {
    await reply.code(404).send({
      error: {
        code: "ROUTE_NOT_FOUND",
        message: "接口不存在",
      },
    });
  });

  return app;
}

function resolveSiteUrl(
  request: FastifyRequest,
  configuredSiteUrl?: string,
): string {
  if (configuredSiteUrl) return configuredSiteUrl.replace(/\/+$/, "");
  // 服务位于反向代理后时 request.protocol 往往是 http，优先采用代理
  // 转发的原始协议，避免 sitemap/robots 声明不可达的 http 地址。
  const forwardedProtoHeader = request.headers["x-forwarded-proto"];
  const forwardedProto = (
    Array.isArray(forwardedProtoHeader)
      ? forwardedProtoHeader[0]
      : forwardedProtoHeader
  )
    ?.split(",", 1)[0]
    ?.trim()
    .toLowerCase();
  const protocol =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : request.protocol;
  try {
    return new URL(
      `${protocol}://${request.headers.host ?? "localhost"}`,
    ).origin;
  } catch {
    return "http://localhost";
  }
}

function secureTokenEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer);
}

function hasValidAdminToken(
  authorization: string | undefined,
  adminToken: string,
): boolean {
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  return Boolean(
    match && secureTokenEquals(match[1]!, adminToken),
  );
}

function isAnonymousWriteRequest(method: string, url: string): boolean {
  const path = url.split("?", 1)[0] ?? url;
  if (
    method === "PUT" &&
    /^\/api\/files\/[^/]+\/tags$/.test(path)
  ) {
    return true;
  }
  if (method !== "POST") return false;
  return (
    // 管理员验证路由在 handler 内自检 Token（见 /api/admin/verify），
    // 全局钩子放行以便限流先计数。
    path === "/api/admin/verify" ||
    /^\/api\/storage-locations\/[^/]+\/unlock$/.test(path) ||
    path === "/api/files/folder" ||
    path === "/api/files/upload" ||
    /^\/api\/files\/[^/]+\/copy$/.test(path)
  );
}
