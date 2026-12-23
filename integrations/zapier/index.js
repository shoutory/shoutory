const creates = require("./creates");
const newEvent = require("./trigger");
const { call } = require("./lib/request");
const { version } = require("./package.json");

const authentication = {
  type: "custom",
  fields: [
    { key: "server", label: "Server URL", required: true, helpText: "https://host with no path" },
    { key: "api_key", label: "API key", type: "password", required: true },
    { key: "workspace_id", label: "Workspace ID", required: true },
  ],
  test: (z, bundle) => call(z, bundle, { method: "GET", path: "/api/v1/me" }),
};

module.exports = {
  version,
  // The version of zapier-platform-core to install before a push.
  platformVersion: "19.3.0",
  authentication,
  creates,
  triggers: { [newEvent.key]: newEvent },
};
