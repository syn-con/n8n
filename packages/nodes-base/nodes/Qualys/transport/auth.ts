import { requestPath, type IHttpRequestOptions, type WithRequestTarget } from 'n8n-workflow';

import { describeTokenFailure, extractToken } from './token';
import type { QualysCredential, QualysPlane, QualysRequestContext } from './types';

/**
 * How a request authenticates, chosen by the node's Authentication field.
 *
 *   API                       username and password      API client
 *   ot, gateway (`/ot/*`)     `userToken`                `client`
 *   csam (`/rest/2.0/`)       `userToken`                `client` (rejected for now)
 *   fo (`qualysapi` `/api/`)  `basic`                    `client`
 *
 * `client` is handled by the `qualysApiClientApi` credential: it gets the token
 * and n8n stores it in the credential.
 *
 * `userToken` and `basic` both use the username and password. The gateway does
 * not take HTTP Basic, so there they get a token from `POST /auth`. The platform
 * API takes HTTP Basic directly.
 *
 * Asset Management answers a client token with `400 Invalid Subscription Id`.
 * Qualys support confirms client support there is a work in progress, so the
 * client path stays wired and `explain()` in ./index.ts points to the username
 * and password method instead.
 */
export type AuthMode = 'client' | 'userToken' | 'basic';

/** `authType` is set from the node's Authentication field when the credential is loaded. */
export function usesApiClient(credentials: QualysCredential): boolean {
	return credentials.authType === 'apiClient';
}

export function hasClient(credentials: QualysCredential): boolean {
	return Boolean(credentials.clientId?.trim() && credentials.clientSecret?.trim());
}

export function hasUser(credentials: QualysCredential): boolean {
	return Boolean(credentials.username?.trim() && credentials.password);
}

/** Whether the credential has the fields the selected method needs. */
export function isConfigured(credentials: QualysCredential, mode: AuthMode): boolean {
	return mode === 'client' ? hasClient(credentials) : hasUser(credentials);
}

export function selectAuthMode(credentials: QualysCredential, plane: QualysPlane): AuthMode {
	if (usesApiClient(credentials)) {
		return 'client';
	}

	return plane === 'fo' ? 'basic' : 'userToken';
}

export function describeMissingAuth(credentials: QualysCredential): string {
	return usesApiClient(credentials)
		? 'The Qualys credential has no API client ID or secret.'
		: 'The Qualys credential has no username or password.';
}

/**
 * Gateway tokens for the username and password method, kept for one node run.
 *
 * The `qualysApi` credential has no host field and n8n does not change it, so
 * it cannot get and store a gateway token itself. The token is kept only as
 * long as the node's execution context exists: a WeakMap entry goes away with
 * the context, so nothing is shared between runs, workflows or n8n instances.
 */
const RUN_TOKENS = new WeakMap<QualysRequestContext, Map<string, string>>();

function tokenRequest(
	credentials: QualysCredential,
	gatewayUrl: string,
): WithRequestTarget<IHttpRequestOptions> {
	return {
		method: 'POST',
		baseURL: gatewayUrl,
		url: requestPath`/auth`,
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			username: (credentials.username ?? '').trim(),
			password: credentials.password ?? '',
			token: 'true',
		}).toString(),
		json: false,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
	};
}

async function requestUserToken(
	this: QualysRequestContext,
	credentials: QualysCredential,
	gatewayUrl: string,
): Promise<string> {
	const request: WithRequestTarget<IHttpRequestOptions> = tokenRequest(credentials, gatewayUrl);
	const response = (await this.helpers.httpRequest(request)) as {
		statusCode?: number;
		body?: unknown;
	};

	// POST /auth answers 201.
	const statusCode = response.statusCode ?? 0;
	if (statusCode < 200 || statusCode > 299) {
		throw new Error(
			`Qualys authentication failed (userToken): ${describeTokenFailure(response.body, statusCode)}`,
		);
	}

	const token = extractToken(response.body);
	if (!token) {
		throw new Error('Qualys authentication (userToken) returned no token');
	}

	return token;
}

/** A gateway token for the username and password method, reused within one node run. */
export async function getUserToken(
	this: QualysRequestContext,
	credentials: QualysCredential,
	gatewayUrl: string,
	forceRefresh = false,
): Promise<string> {
	let tokens = RUN_TOKENS.get(this);
	if (!tokens) {
		tokens = new Map();
		RUN_TOKENS.set(this, tokens);
	}

	const cached = tokens.get(gatewayUrl);
	if (cached && !forceRefresh) {
		return cached;
	}

	const token = await requestUserToken.call(this, credentials, gatewayUrl);
	tokens.set(gatewayUrl, token);
	return token;
}
