FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/services/sol-rewards
COPY services/sol-rewards/package.json services/sol-rewards/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node base44/shared/solRewards /app/base44/shared/solRewards
COPY --chown=node:node services/sol-rewards ./
USER node
CMD ["node", "scripts/start-launch.js", "/config/gateway.json"]
