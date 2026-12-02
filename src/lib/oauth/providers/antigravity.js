import crypto from "crypto";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { ANTIGRAVITY_CONFIG } from "../constants/oauth.js";

function validateClientConfig(config) {
  const missing = [
    ["clientId", "ANTIGRAVITY_OAUTH_CLIENT_ID"],
    ["clientSecret", "ANTIGRAVITY_OAUTH_CLIENT_SECRET"],
  ].filter(([key]) => typeof config[key] !== "string" || !config[key].trim());

  if (missing.length) {
    throw new Error(
      `Antigravity OAuth 尚未配置：缺少 ${missing.map(([, name]) => name).join("、")}。请联系管理员配置有效的 OAuth 客户端；Google One 订阅不会自动提供这些应用凭据。`
    );
  }
}

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    validateClientConfig(config);
    if (!codeChallenge) throw new Error("Missing Antigravity PKCE challenge");
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state: state,
      access_type: "offline",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "consent",
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    validateClientConfig(config);
    if (!codeVerifier) throw new Error("Missing Antigravity PKCE verifier");
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Token exchange failed: ${error}`);
    }

    return await response.json();
  },
  postExchange: async (tokens) => {
    // Whose account this is. No internal header: this goes to Google, not to us.
    const userInfoRes = await fetch(`${ANTIGRAVITY_CONFIG.userInfoUrl}?alt=json`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const userInfo = userInfoRes.ok ? await userInfoRes.json() : {};

    // The project the account is served under, set up when it has none: the same
    // lookup a request makes, so an account is ready when the sign-in ends. It used
    // to be set up only when it already had a project, which is the account that
    // needs no setting up; one without was saved with no project and never got one.
    // Never fails the sign-in: a request resolves the project again when it is missing.
    let projectId = "";
    try {
      projectId = await getProjectIdForConnection(`oauth:${crypto.randomUUID()}`, tokens.access_token, "antigravity") || "";
    } catch (e) {
      console.log("Antigravity project lookup failed:", e?.message);
    }

    return { userInfo, projectId };
  },
  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;
