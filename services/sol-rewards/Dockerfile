FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/services/sol-rewards
COPY services/sol-rewards/package.json services/sol-rewards/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# Keep bigint-buffer's vulnerable native conversion unavailable. The pinned
# SDK uses its JavaScript fallback; dependency updates must preserve this gate.
RUN node --input-type=module -e 'import { readdir } from "node:fs/promises"; if ((await readdir("node_modules/bigint-buffer", { recursive: true })).some(name => name.endsWith(".node"))) throw new Error("BIGINT_NATIVE_BINDING_FORBIDDEN");'
COPY --chown=node:node base44/shared/solRewards /app/base44/shared/solRewards
COPY --chown=node:node services/sol-rewards ./
USER node
CMD ["node", "scripts/start-launch.js", "/config/gateway.json"]
