# ---- Build Stage ----
FROM node:22.22.0-alpine3.22 AS builder

# Set the working directory in the container to /console
WORKDIR /console

# Create the pnpm directory and set the PNPM_HOME environment variable
RUN mkdir -p ~/.pnpm
ENV PNPM_HOME=/root/.pnpm

# Set environment
ARG ENVIRONMENT=production

# Attribution
ARG DISABLE_FLEETBASE_ATTRIBUTION=false
ENV DISABLE_FLEETBASE_ATTRIBUTION=$DISABLE_FLEETBASE_ATTRIBUTION

# Add the pnpm global bin to the PATH
ENV PATH=/root/.pnpm/bin:$PATH
# Write dist/host-modules.json in every build, development included: the API's extension installer checks
# prebuilt engines against it (REGISTRY_HOST_MODULES_PATH=http://console:4200/host-modules.json).
ENV FLEETBASE_HOST_MODULES=1

# Copy package metadata first for better dependency caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Copy over .npmrc if applicable
COPY .npmr[c] ./

# Install global dependencies
RUN npm install -g ember-cli pnpm 

# Install git
# No ssh client or GitHub known_hosts: every dependency comes from the npm registry (pnpm-lock.yaml), none over git+ssh.
RUN apk update && apk add git

# Install app dependencies
RUN pnpm install --frozen-lockfile

# Copy the console directory contents into the container at /console
COPY . .

# A production build ignores fleetbase.config.json unless this is "false". With it, one image serves any
# installation: mount the file with that installation's hosts over /usr/share/nginx/html/fleetbase.config.json.
# No default and no ENV, so a build without the argument is unchanged.
ARG DISABLE_RUNTIME_CONFIG

# Build the application
RUN pnpm build --environment $ENVIRONMENT

# ---- Serve Stage ----
FROM nginx:alpine

# Copy the built app to our served directory
COPY --from=builder /console/dist /usr/share/nginx/html

# Expose the port nginx is bound to
EXPOSE 4200

# Use custom nginx.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Start Nginx server
CMD ["nginx", "-g", "daemon off;"]
