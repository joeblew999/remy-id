// The Staff box on /admin/users (plans/product.md stage 8): ADMIN_EMAILS, the bootstrap list (always
// staff, never changed here), then the people staff added, with "Add staff" and "Remove staff". Every
// action is a contract procedure (users.staff.*); the server decides, this only hides what the
// viewer can't do. While Cloudflare Access is in front of Admin, each answer names the command that
// gives Access the new list.
import { UserMinus, UserPlus } from "lucide-react";
import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { AccountMe } from "../contract/account";
import type { StaffList } from "../contract/admin";
import {
  STAFF_ADD_EFFECT,
  STAFF_BOOTSTRAP_HINT,
  STAFF_BOOTSTRAP_LABEL,
  STAFF_CHANGE_OUTCOME_LABEL,
  STAFF_NO_ACCOUNT_LABEL,
  STAFF_REMOVE_EFFECT,
  capabilityLabel,
} from "../lib/admin/admin-catalog";
import { rpc } from "../lib/shared/rpc-client";
import { rpcErrorMessage } from "../lib/shared/rpc-errors";
import { can } from "../lib/auth/viewer";
import { ListCard, fieldClass, metaLine, useWhen } from "./AdminKit";
import { ConfirmAction } from "./ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "./Notice";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

/** Catalog sentences mark commands with backticks (for the CLI); show those as code here. */
function withCode(text: string): ReactNode {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code key={part} className="font-mono text-foreground">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

export function StaffPanel({
  viewer,
  staff,
  loadError,
  onChanged,
}: {
  viewer: AccountMe;
  staff: StaffList | null;
  loadError: string | null;
  /** Reloads the page's data after a change. */
  onChanged: () => Promise<void>;
}) {
  const feedback = useFeedback();
  const when = useWhen();
  const [email, setEmail] = useState("");
  const [adding, setAdding] = useState(false);
  const canAdd = can(viewer, "staff:write");
  const canRemove = can(viewer, "staff:remove");
  const self = viewer.user?.email.toLowerCase() ?? null;

  async function add(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!address) {
      return;
    }
    setAdding(true);
    try {
      const done = await rpc.users.staff.add({ email: address });
      feedback.success(
        "staff",
        [
          `${STAFF_CHANGE_OUTCOME_LABEL[done.outcome]}: ${done.email}.`,
          done.accessNote ? ` ${done.accessNote}` : "",
        ].join(""),
      );
      setEmail("");
      await onChanged();
    } catch (error_) {
      feedback.error("staff", rpcErrorMessage(error_));
    } finally {
      setAdding(false);
    }
  }

  async function remove(address: string) {
    try {
      const done = await rpc.users.staff.remove({ email: address });
      feedback.success(
        "staff",
        [
          `${STAFF_CHANGE_OUTCOME_LABEL[done.outcome]}: ${done.email}.`,
          done.accessNote ? ` ${done.accessNote}` : "",
        ].join(""),
      );
      await onChanged();
    } catch (error_) {
      feedback.error("staff", rpcErrorMessage(error_));
    }
  }

  return (
    <section aria-labelledby="staff-heading" className="space-y-3">
      <div className="min-w-0 space-y-0.5">
        <h2 id="staff-heading" className="text-base font-semibold tracking-tight">
          {capabilityLabel("users.staff.list")}
        </h2>
        <p className="text-xs text-muted-foreground">
          Staff manage Remy ID here, from the command line and through the MCP connector. Addresses
          in {STAFF_BOOTSTRAP_LABEL} are always staff; add and remove everyone else here.
        </p>
      </div>
      {canAdd ? (
        <form onSubmit={(e) => void add(e)} className="flex flex-col gap-1.5">
          <label htmlFor="staff-email" className="text-sm font-medium">
            Email address
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="staff-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={adding}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              dir="ltr"
              placeholder="someone@example.com"
              aria-describedby="staff-email-hint"
              className={`${fieldClass} h-8 w-full sm:w-72`}
            />
            <Button type="submit" variant="outline" size="sm" disabled={adding || !email.trim()}>
              <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
              {adding ? "Adding…" : capabilityLabel("users.staff.add")}
            </Button>
          </div>
          <p id="staff-email-hint" className="max-w-prose text-xs text-muted-foreground">
            {STAFF_ADD_EFFECT}
          </p>
        </form>
      ) : null}
      <FeedbackNotice feedback={feedback.at("staff")} onDismiss={feedback.clear} />
      {staff?.accessNote ? (
        <InlineNotice tone="info">{withCode(staff.accessNote)}</InlineNotice>
      ) : null}
      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
      {staff ? (
        <ListCard busy={false}>
          {staff.bootstrap.map((member) => (
            <li
              key={`bootstrap:${member.email}`}
              className="flex flex-wrap items-center gap-2 px-4 py-3"
            >
              <span className="text-sm font-medium break-all">{member.email}</span>
              <Badge variant="secondary" title={STAFF_BOOTSTRAP_HINT}>
                {STAFF_BOOTSTRAP_LABEL}
              </Badge>
              {member.hasAccount ? null : <Badge variant="outline">{STAFF_NO_ACCOUNT_LABEL}</Badge>}
            </li>
          ))}
          {staff.items.map((member) => (
            <li
              key={member.email}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium break-all">{member.email}</span>
                  {member.hasAccount ? null : (
                    <Badge variant="outline">{STAFF_NO_ACCOUNT_LABEL}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {metaLine([`Added ${when(member.addedAt)}`, `by ${member.addedBy}`])}
                </p>
              </div>
              {canRemove && member.email !== self ? (
                <ConfirmAction
                  align="end"
                  variant="ghost"
                  icon={UserMinus}
                  label={capabilityLabel("users.staff.remove")}
                  question={`Remove ${member.email} from staff?`}
                  effect={STAFF_REMOVE_EFFECT}
                  confirmLabel={capabilityLabel("users.staff.remove")}
                  busyLabel="Removing…"
                  onConfirm={() => remove(member.email)}
                />
              ) : null}
            </li>
          ))}
        </ListCard>
      ) : null}
      {staff && staff.nextCursor ? (
        <p className="text-xs text-muted-foreground">
          {staff.added - staff.items.length} more staff added here. Run{" "}
          <code className="font-mono text-foreground">bun run admin staff list -- --all</code> to
          see every one.
        </p>
      ) : null}
    </section>
  );
}
