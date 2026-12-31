# syntax=docker/dockerfile:1
# 构建阶段：安装完整依赖（含 devDependencies）并产出 Web 静态资源与打包后的服务端。
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.31.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build

# 生产依赖阶段：dependencies 只保留 Node 服务实际 import 的 express；React、Capacitor、ExcelJS、
# 字体与构建/测试工具都在 devDependencies，不会进入运行时镜像。--ignore-scripts 避免安装期执行依赖脚本。
FROM node:24-bookworm-slim AS prod-deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.31.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# 运行阶段：仅复制生产依赖与构建产物，以镜像内置的非 root 用户 node（uid/gid 1000）运行。
FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    LANSTOCK_STORAGE_DIR=/data \
    LANSTOCK_IMAGE_MAX_FILES=10000 \
    LANSTOCK_IMAGE_MAX_TOTAL_BYTES=536870912
COPY --from=build /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
# /data 预先创建并交给 node 用户：命名卷首次挂载会继承该属主；
# 若改为宿主机目录 bind mount（如 ./data:/data），请先在宿主机 chown -R 1000:1000 ./data。
RUN mkdir -p /data && chown -R node:node /data
USER node
EXPOSE 8787
VOLUME ["/data"]
# 健康检查读取运行时 PORT（缺省 8787），自定义端口时不会误判。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const port=process.env.PORT||8787;fetch('http://127.0.0.1:'+port+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist-server/index.js"]
