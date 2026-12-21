import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "afpnews-mcp-server",
		compatibilityDate: "2026-08-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/http/worker.ts",
		// jub.cool must be an active zone on this account: cf deploy provisions the DNS record + SSL.
		domains: ["afpnews-mcp.jub.cool"],
		env: {
			APICORE_BASE_URL: bindings.text("https://afp-apicore-prod.afp.com"),
			MCP_SERVER_URL: bindings.text("https://afpnews-mcp.jub.cool"),
			// Every AI client with a fixed (non-localhost) OAuth callback URL, comma-separated.
			// localhost/127.0.0.1 redirect_uris are always allowed: see isAllowedRedirectUri() in src/http/login-page.ts.
			MCP_ALLOWED_REDIRECT_URIS: bindings.text("https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect,https://chatgpt.com/oauth/callback,https://chat.openai.com/oauth/callback,https://callback.mistral.ai/v1/integrations_auth/oauth2_callback"),
			// Values set with `cf workers secrets update <NAME> --worker afpnews-mcp-server`.
			APICORE_API_KEY: bindings.secret(),
			JWT_SECRET: bindings.secret(),
		},
	},
});
