# Deploy bundle: the files a stack host needs next to the images, pushed to the registry as
# fleetbase-deploy-bundle. Built by the Jenkinsfile with deploy/ as the context (the root
# .dockerignore hides deploy/*, so the repository root cannot be the context):
#   docker build -f deploy/bundle/Dockerfile --build-arg REVISION=<commit> deploy
# The revision label must equal the one of the api, console and socket images.
# deploy/quadlet/ and deploy/env/ let fleetbase-deploy refuse a host whose installed units or API
# constants differ from the ones of the commit it deploys; docker-entrypoint-initdb.d/ does the same
# for the MySQL init scripts.
# bundle.test.mjs pins this instruction list.
FROM scratch
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
COPY quadlet/ deploy/quadlet/
COPY env/ deploy/env/
COPY mysql/initdb.d/ docker-entrypoint-initdb.d/
