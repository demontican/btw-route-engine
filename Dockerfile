# Be My Agent 플랫폼 안 MCP 서버(「MCP Server 배포」 → Git 소스 빌드)용 이미지.
# - 컨테이너 포트 8000(플랫폼 기본값, 등록 창의 컨테이너 포트는 비워 두거나 8000)
# - MCP 주소: /mcp (Streamable HTTP, 상태 없음)
# - 바깥으로 나가는 호출 없음: 경로는 이미지 안 노선 데이터 근사, TMAP 키를 읽지 않는다
# - 지도 링크는 기본 꺼짐. 계획을 저장하지 않고 답변 안 글자 노선만 준다(src/node.ts 참고)

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# wrangler(workerd) 등 Cloudflare 개발 도구의 설치 스크립트는 필요 없으므로 돌리지 않는다
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY map ./map
RUN npm run map:build && npm run build:node

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist/server.mjs ./dist/server.mjs
COPY --from=build /app/public ./public
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.mjs"]
