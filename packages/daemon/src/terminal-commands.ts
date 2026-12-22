import type { SlashCommandWire } from "@omp-web/protocol";

/** The omp builtin a slash message names, or null. The registry is loaded on first use only: it pulls in much of omp. */
async function builtinOf(text: string) {
	const [{ parseSlashCommand }, { lookupBuiltinSlashCommand }] = await Promise.all([
		import("@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse"),
		import("@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry"),
	]);
	const parsed = parseSlashCommand(text);
	const builtin = parsed && lookupBuiltinSlashCommand(parsed.name);
	return parsed && builtin ? { name: parsed.name, textMode: builtin.handle !== undefined } : null;
}

/** Whether omp's RPC mode runs `message` itself as a builtin (anything else would reach the model as a prompt). */
export async function isTextModeBuiltin(message: string): Promise<boolean> {
	return (await builtinOf(message))?.textMode === true;
}

/**
 * Why `message` must not go to omp, or null when it may: omp's RPC mode forwards a builtin it has no text-mode handler
 * for (`/new`, `/tree`, `/plan`, `/settings`, … — they open terminal UI) to the model as an ordinary prompt. A session
 * command of the same name (extension, custom, file, skill: listed in `commands`) still runs and is let through.
 */
export async function terminalOnlyCommand(
	message: string,
	commands: readonly SlashCommandWire[],
): Promise<string | null> {
	const text = message.trimStart();
	if (!text.startsWith("/")) return null;
	const builtin = await builtinOf(text);
	if (!builtin || builtin.textMode) return null;
	if (commands.some(c => c.name === builtin.name || c.aliases?.includes(builtin.name))) return null;
	return `/${builtin.name} only works in omp's terminal UI; omp-web cannot run it`;
}
