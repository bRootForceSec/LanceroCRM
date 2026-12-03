// The public half of the key that signs the LanceroCRM folder's updates (lancero-update.json.sig on each release).
// The private half is the repository's UPDATE_SIGNING_KEY secret and is never in the code. A folder only installs an
// update this key's owner signed, so someone who could change a release's files still can't push code to agents.
// Null until the key is made: the folder then says updates aren't set up yet, and never installs one.

export const UPDATE_PUBLIC_KEY: string | null = null;
