FROM node:22-alpine

# Install meshmind globally (as root), then drop privileges.
RUN npm install -g meshmind && npm cache clean --force

# The server only needs to read mounted code and write its store under $HOME.
USER node
WORKDIR /home/node

# Start the MCP server over stdio
ENTRYPOINT ["meshmind"]
