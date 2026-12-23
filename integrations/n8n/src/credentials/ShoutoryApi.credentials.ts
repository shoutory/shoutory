// The test of a connection is a request n8n makes itself, so the address is checked here as well: any other address
// than https, or this machine, becomes empty and nothing is sent.
const SAFE_SERVER =
  "={{ /^(https:\\/\\/[^/?#@]+|http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?)\\/?$/.test($credentials.serverUrl) ? $credentials.serverUrl : '' }}";

export class ShoutoryApi {
  name = "shoutoryApi";
  displayName = "Shoutory API";
  documentationUrl = "https://github.com/shoutory/shoutory/blob/main/integrations/n8n/README.md";
  properties = [
    {
      displayName: "Server URL",
      name: "serverUrl",
      type: "string",
      default: "",
      placeholder: "https://social.example.com",
      required: true,
    },
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      required: true,
    },
    { displayName: "Workspace ID", name: "workspaceId", type: "string", default: "", required: true },
  ];
  authenticate = {
    type: "generic",
    properties: { headers: { Authorization: "=Bearer {{$credentials.apiKey}}" } },
  };
  test = { request: { baseURL: SAFE_SERVER, url: "/api/v1/me", disableFollowRedirect: true } };
}
