import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { migrateToCurrentVersion } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { getBlobsDir } from "@oh-my-pi/pi-utils/dirs";

/** The header and entries of a session file as omp itself loads them: migrated, image blobs restored. Never writes. */
export async function readSessionFile(path: string): Promise<FileEntry[]> {
	const file = await loadEntriesFromFile(path, undefined, { throwIfMissing: true });
	migrateToCurrentVersion(file);
	await resolveBlobRefsInEntries(file, new BlobStore(getBlobsDir()));
	return file;
}
