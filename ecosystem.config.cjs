// Replaces the base image's process list: Purgatorium runs only the API. The base
// image also starts an MCP server and the MCP Inspector (with auth disabled),
// which sandboxes could reach over traefik-net.
module.exports = {
  apps: [
    {
      name: "api",
      script: "node_modules/.bin/tsx",
      args: "server.ts",
      // Its output goes to the container's log; pm2 would also keep it in files without end, in memory now (/tmp)
      out_file: "/dev/null",
      error_file: "/dev/null",
    },
  ],
};
