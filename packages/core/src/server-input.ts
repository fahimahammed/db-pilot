/** The same rules for the CLI and the API. */
export const SERVER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const HOST_NAME = /^[A-Za-z0-9.:_%-]{1,253}$/;
export const LOGIN_NAME = /^[\w.-]{1,64}$/;
export const HOST_KEY = /^SHA256:[A-Za-z0-9+/]{43}$/;
