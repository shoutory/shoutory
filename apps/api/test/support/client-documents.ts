// What two clients really publish and send, kept word for word.

/** https://vscode.dev/oauth/client-metadata.json, read 2026-12-28. */
export const VSCODE_DOCUMENT = {
  client_name: "Visual Studio Code",
  logo_uri: "https://code.visualstudio.com/assets/branding/code-stable.png",
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  application_type: "native",
  client_id: "https://vscode.dev/oauth/client-metadata.json",
  client_uri: "https://vscode.dev/product",
  redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
};

/** https://chatgpt.com/oauth/client.json, read 2026-12-28. */
export const CHATGPT_DOCUMENT = {
  client_id: "https://chatgpt.com/oauth/client.json",
  client_uri: "https://chatgpt.com/",
  client_ip_ranges_uri: "https://openai.com/chatgpt-connectors-oauth.json",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};

// The body VS Code posts when it registers itself, without a scope:
// https://raw.githubusercontent.com/microsoft/vscode/97b635a8255ca02a193f0b871d14739430fa1589/src/vs/base/common/oauth.ts
// (`fetchDynamicRegistration`), read 2026-12-28.
export const VSCODE_REGISTRATION = {
  client_name: "Visual Studio Code",
  client_uri: "https://code.visualstudio.com",
  response_types: ["code"],
  redirect_uris: [
    "https://insiders.vscode.dev/redirect",
    "https://vscode.dev/redirect",
    "http://127.0.0.1/",
    "http://127.0.0.1:33418/",
  ],
  token_endpoint_auth_method: "none",
  application_type: "native",
};

/** The grants it names for a server that lists none; for ours it names the two our metadata lists. */
export const VSCODE_ALL_GRANTS = [
  "authorization_code",
  "refresh_token",
  "urn:ietf:params:oauth:grant-type:device_code",
];
