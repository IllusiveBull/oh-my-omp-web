import type { GatewaySessionInfo, MachineSummary, PullRequestLink } from "@omp-web/protocol";
import {
	CircleCheck,
	CircleDashed,
	CircleSlash,
	CircleX,
	ExternalLink,
	GitMerge,
	GitMergeConflict,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Unlink,
} from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { badgeOrder, pullRequestNumber, pullRequestSummary, pullRequestTone } from "../lib/pull-request";
import { formatAbsolute } from "../lib/time";
import type { DaemonClient } from "../store/daemon-client";
import { ChipMenu } from "./chip-menu";
import { changeSummary, DiffLines } from "./files/diff-stat";
import { IconButton } from "./ui/icon-button";

const STATE_ICON = {
	open: GitPullRequest,
	draft: GitPullRequestDraft,
	merged: GitMerge,
	closed: GitPullRequestClosed,
} as const;

const CHECKS_ICON = {
	none: null,
	pending: CircleDashed,
	passing: CircleCheck,
	failing: CircleX,
	cancelled: CircleSlash,
} as const;

/** A linked pull request in a few characters. Phrasing elements only, so it can sit inside a button. */
function PullRequestBadge({ link }: { link: PullRequestLink }): ReactNode {
	const { status } = link;
	const StateIcon = STATE_ICON[status?.state ?? "open"];
	const over = status?.state === "merged" || status?.state === "closed";
	const ChecksIcon = over ? null : CHECKS_ICON[status?.checks ?? "none"];
	const size = status?.changes ? `, ${changeSummary(status.changes)}` : "";
	const text = `Pull request ${pullRequestNumber(link)}: ${pullRequestSummary(link)}${size}`;
	return (
		<span
			className={`pr-badge pr-badge--${pullRequestTone(link)}`}
			data-testid="pr-badge"
			role="img"
			aria-label={text}
			title={text}
		>
			<StateIcon size={12} aria-hidden="true" />
			{pullRequestNumber(link)}
			{!over && status?.merge === "conflicting" && <GitMergeConflict size={12} aria-hidden="true" />}
			{ChecksIcon && <ChecksIcon size={12} aria-hidden="true" />}
		</span>
	);
}

/** The first `limit` links in {@link badgeOrder}, and how many more there are. */
export function PullRequestBadges({ links, limit }: { links: readonly PullRequestLink[]; limit: number }): ReactNode {
	const shown = badgeOrder(links).slice(0, limit);
	return (
		<span className="pr-badges">
			{shown.map(link => (
				<PullRequestBadge key={link.url} link={link} />
			))}
			{links.length > shown.length && <span className="pr-more">+{links.length - shown.length}</span>}
		</span>
	);
}

interface MenuProps {
	client: DaemonClient;
	machine: string;
	machineInfo?: MachineSummary;
	session: GatewaySessionInfo;
}

/** The header's pull request chip: the linked ones with their state, and a field to link another by its address. */
export function PullRequestMenu({ client, machine, machineInfo, session }: MenuProps): ReactNode {
	const links = session.pullRequests ?? [];
	const [url, setUrl] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const change = async (t: "pr.link" | "pr.unlink", target: string): Promise<void> => {
		setBusy(true);
		setError(null);
		const ack = await client.changePullRequest(machine, session.id, t, target);
		setBusy(false);
		if (!ack.ok) setError(ack.error);
		else if (t === "pr.link") setUrl("");
	};
	const submit = (e: FormEvent): void => {
		e.preventDefault();
		if (url.trim() !== "") void change("pr.link", url.trim());
	};

	return (
		<ChipMenu
			label={
				links.length > 0 ? (
					<PullRequestBadges links={links} limit={2} />
				) : (
					<>
						<GitPullRequest size={12} aria-hidden="true" /> Link PR
					</>
				)
			}
			title={links.length > 0 ? "Linked pull requests" : "Link a pull request to this session"}
			buttonClass="chip chip--button pr-chip"
			haspopup="dialog"
			onOpen={() => setError(null)}
		>
			{() => (
				<div className="pr-menu" role="dialog" aria-label="Linked pull requests">
					{links.toReversed().map(link => (
						<div key={link.url} className="pr-item" data-testid="pr-item">
							<div className="pr-item-head">
								<PullRequestBadge link={link} />
								<a className="pr-link" href={link.url} target="_blank" rel="noreferrer">
									{link.status?.title ?? link.url} <ExternalLink size={12} aria-hidden="true" />
								</a>
								<IconButton
									icon={Unlink}
									label={`Unlink ${pullRequestNumber(link)}`}
									small
									disabled={busy}
									onClick={() => void change("pr.unlink", link.url)}
								/>
							</div>
							<div className="pr-note pr-summary">
								{pullRequestSummary(link)}
								{link.status?.changes && (
									<span className="diffstat" title={changeSummary(link.status.changes)}>
										<DiffLines {...link.status.changes} />
									</span>
								)}
							</div>
							{link.status && link.status.failed.length > 0 && (
								<ul className="pr-failed">
									{link.status.failed.map(name => (
										<li key={name}>{name}</li>
									))}
								</ul>
							)}
							{link.error && <div className="form-error">Could not read it: {link.error}</div>}
						</div>
					))}
					{links.length > 0 && machineInfo?.online === false && (
						<div className="pr-note">
							{machineInfo.name} is offline: state as of {formatAbsolute(machineInfo.lastSeen)}.
						</div>
					)}
					<form className="pr-form" onSubmit={submit}>
						<input
							type="url"
							name="pull-request"
							aria-label="Pull request address"
							placeholder="https://github.com/owner/repo/pull/123"
							value={url}
							onChange={e => setUrl(e.target.value)}
						/>
						<button type="submit" className="btn btn--small" disabled={busy || url.trim() === ""}>
							Link
						</button>
					</form>
					{error && (
						<div className="form-error" role="alert">
							{error}
						</div>
					)}
				</div>
			)}
		</ChipMenu>
	);
}
