// The public half of the key that signs the LanceroCRM folder's updates (lancero-update.json.sig on each release).
// The private half is the repository's UPDATE_SIGNING_KEY secret and is never in the code. A folder only installs an
// update this key's owner signed, so someone who could change a release's files still can't push code to agents.
// Null would mean updates aren't set up: the folder then says so, and never installs one.

export const UPDATE_PUBLIC_KEY: string | null = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAEnYTrDBRC67cHMu6KimYrxsZZ4PnnKlhZqlwmums4yg=
-----END PUBLIC KEY-----
`;
