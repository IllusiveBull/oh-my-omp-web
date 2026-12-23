export interface Toast {
	id: number;
	message: string;
}

/** The oldest gives way: a burst of failures must not cover the page. */
const MAX_TOASTS = 4;

/** Failures of actions whose place on the page has nothing left to show; the `Toaster` draws them and times them out. */
class Toasts {
	#items: readonly Toast[] = [];
	#nextId = 1;
	readonly #listeners = new Set<() => void>();

	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	readonly getSnapshot = (): readonly Toast[] => this.#items;

	/** Shows `message`; one already shown is replaced, so repeating a failed action restarts its time. */
	error(message: string): void {
		const others = this.#items.filter(t => t.message !== message);
		this.#set([...others, { id: this.#nextId++, message }].slice(-MAX_TOASTS));
	}

	dismiss(id: number): void {
		this.#set(this.#items.filter(t => t.id !== id));
	}

	#set(items: readonly Toast[]): void {
		this.#items = items;
		for (const listener of this.#listeners) listener();
	}
}

export const toasts = new Toasts();
