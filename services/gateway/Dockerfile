# Build from the repository root (the gateway also serves the frontend):
#   docker build -f services/gateway/Dockerfile .
FROM node:22-alpine
WORKDIR /app

# Planet / sky textures from Solar System Scope (CC BY 4.0, https://www.solarsystemscope.com/textures/).
# Downloaded at build time; if a download fails the app falls back to plain colours.
RUN mkdir -p /app/assets/textures && cd /app/assets/textures && \
    for f in 2k_sun.jpg 2k_mercury.jpg 2k_venus_atmosphere.jpg 2k_earth_daymap.jpg 2k_earth_nightmap.jpg \
             2k_earth_clouds.jpg 2k_moon.jpg 2k_mars.jpg 2k_jupiter.jpg 2k_saturn.jpg 2k_saturn_ring_alpha.png \
             2k_uranus.jpg 2k_neptune.jpg 2k_ceres_fictional.jpg 2k_eris_fictional.jpg 2k_haumea_fictional.jpg \
             2k_makemake_fictional.jpg 2k_stars_milky_way.jpg; do \
      wget -q -T 30 "https://www.solarsystemscope.com/textures/download/$f" || echo "warning: could not download $f"; \
    done; ls -la

COPY services/gateway/package.json .
RUN npm install --omit=dev
COPY services/gateway/src ./src
COPY frontend ./public
ENV PORT=8080 FRONTEND_DIR=/app/public ASSETS_DIR=/app/assets
EXPOSE 8080
CMD ["node", "src/server.js"]
