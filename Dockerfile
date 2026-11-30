# Djari, hosted test copy (Hugging Face Space, Docker). One container: the server
# serves the built app and the API on port 7860, behind DJARI_PASSWORD.
# Settings come from the Space's secrets and variables: DJARI_PASSWORD,
# DJARI_MODEL_KEY (the model key), DJARI_MODEL_URL, DJARI_MODEL.
FROM node:20-bookworm-slim

# Hugging Face runs the container as user 1000.
RUN useradd -m -u 1000 user || true
USER 1000
ENV HOME=/home/user
WORKDIR /home/user/app

COPY --chown=1000 package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY --chown=1000 . .
RUN npm run build

# The sample files the user guide uses, copied into a fresh workspace at each start.
RUN mkdir -p /home/user/seed && cp demo/kit/livres_2026-08.csv demo/kit/livres_2026-09.csv demo/kit/livres_2026-10.xlsx \
    fixtures/k7/clients_prod.csv fixtures/k7/clients_formation.csv fixtures/k7/header_row3.csv /home/user/seed/

ENV DJARI_HOST=0.0.0.0 \
    DJARI_PORT=7860 \
    DJARI_STATIC=/home/user/app/dist \
    DJARI_WORKSPACE=/home/user/data/workspace \
    DJARI_HOME=/home/user/data/home
EXPOSE 7860
CMD ["sh", "-c", "mkdir -p \"$DJARI_WORKSPACE/files\" && cp -n /home/user/seed/* \"$DJARI_WORKSPACE/files/\"; exec npx tsx server/index.ts"]
