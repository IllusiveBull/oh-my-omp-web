import type { LucideIcon } from "lucide-react";
import { type ComponentPropsWithRef, isValidElement, type ReactNode } from "react";

type IconComponent =
	| LucideIcon
	| ((props: { size?: number; "aria-hidden"?: boolean | "true" | "false" }) => ReactNode);

interface Props extends Omit<ComponentPropsWithRef<"button">, "children"> {
	icon: IconComponent | ReactNode;
	/** Accessible name and tooltip; an icon button always has one. */
	label: string;
	small?: boolean;
	/** Hover turns red: the button closes, deletes or stops something. */
	danger?: boolean;
	/** Extra content over the glyph (an `icon-btn-dot`). */
	children?: ReactNode;
}

function renderIcon(icon: IconComponent | ReactNode, size: number): ReactNode {
	if (isValidElement(icon)) return icon;
	if (typeof icon === "function" || (typeof icon === "object" && icon !== null && "$$typeof" in icon)) {
		const Icon = icon as IconComponent;
		return <Icon size={size} aria-hidden="true" />;
	}
	return icon;
}

/** A square, labelled button holding one lucide glyph or custom SVG (16px; 14px when `small`). */
export function IconButton({ icon, label, small, danger, className, children, ...rest }: Props): ReactNode {
	const classes = ["icon-btn", danger && "icon-btn--danger", className].filter(Boolean).join(" ");
	return (
		<button type="button" aria-label={label} title={label} {...rest} className={classes}>
			{renderIcon(icon, small ? 14 : 16)}
			{children}
		</button>
	);
}
