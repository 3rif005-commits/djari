# Djari, hosted test copy. This public Space holds only this file: Djari's code is
# downloaded at build time from a private repository, with the HF_TOKEN secret.
# Runtime settings come from the Space's secrets and variables:
#   DJARI_PASSWORD, DJARI_MODEL_KEY (the model key), DJARI_MODEL_URL, DJARI_MODEL
FROM node:20-bookworm-slim

USER 1000
ENV HOME=/home/node SRC_REPO=anon0x000/djari-src
WORKDIR /home/node/app

RUN --mount=type=secret,id=HF_TOKEN,mode=0444,required=true \
    node -e "const fs=require('fs');const t=fs.readFileSync('/run/secrets/HF_TOKEN','utf8').trim();fetch('https://huggingface.co/'+process.env.SRC_REPO+'/resolve/main/djari-src.tar.gz',{headers:{authorization:'Bearer '+t}}).then(async r=>{if(!r.ok)throw new Error('code download failed: '+r.status);fs.writeFileSync('/tmp/src.tgz',Buffer.from(await r.arrayBuffer()))})" \
 && tar xzf /tmp/src.tgz && rm /tmp/src.tgz

RUN npm ci --no-audit --no-fund && npm run build

# The sample files the user guide uses, copied into the workspace at each start.
RUN mkdir -p /home/node/seed && cp demo/kit/livres_2026-08.csv demo/kit/livres_2026-09.csv demo/kit/livres_2026-10.xlsx \
    fixtures/k7/clients_prod.csv fixtures/k7/clients_formation.csv fixtures/k7/header_row3.csv /home/node/seed/

ENV DJARI_HOST=0.0.0.0 \
    DJARI_PORT=7860 \
    DJARI_STATIC=/home/node/app/dist \
    DJARI_WORKSPACE=/home/node/data/workspace \
    DJARI_HOME=/home/node/data/home
EXPOSE 7860
CMD ["sh", "-c", "mkdir -p \"$DJARI_WORKSPACE/files\" && cp -n /home/node/seed/* \"$DJARI_WORKSPACE/files/\"; exec npx tsx server/index.ts"]
