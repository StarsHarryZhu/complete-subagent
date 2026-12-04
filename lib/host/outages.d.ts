/**
 * Children whose turn ended in an error. The host tells the parent that a child
 * failed and nothing more, so the parent would guess at the cause: its runtime
 * context says what the error was, word for word, and how to go on.
 *
 * One kind is known by its code: the child's model cannot serve it, because the
 * account is out of quota or balance, or rate-limited past the host's own
 * retries. Any other error is the parent's to read, and to look up when it does
 * not know what it means.
 *
 * The host fixes a step's model before the request, so a retry in the same step
 * would hit the same model; instead the child's turn ends, the host tells the
 * parent the child failed, and the parent's runtime context says why and how to
 * go on. `switch_child_model` then moves the child to another listed model and
 * has it continue its own conversation, as a user switches models in a chat.
 * Both live in memory only: after a restart the parent still has the host's
 * notice that the child failed.
 * @module complete-subagent/host/outages
 */
import type { ChildModel } from '../shared/settings.ts';
import type { LlmFailureLike } from './types.ts';
/**
 * Whether a failed request means its model cannot serve this child now.
 * @param failure - the `LlmFailure` the turn ended with.
 * @returns true for an exhausted quota or balance (HTTP 402 included) and a rate limit the host gave up retrying.
 */
export declare function isModelUnavailable(failure: LlmFailureLike | undefined): boolean;
/** One child stopped by an error, waiting for its parent. */
export interface Outage {
    readonly child: string;
    readonly parent: string;
    /** `provider/model` it ran on, which refused it when {@link isModelUnavailable} says so. */
    readonly model: string;
    readonly failure: LlmFailureLike;
    /** Unix epoch milliseconds. */
    readonly at: number;
}
/** How long a parent is shown an error other than its child's model refusing it: one it has let go of does not stay for good. */
export declare const FAILURE_SHOWN_MS: number;
/** Failures waiting for a parent, and the models that refused each child. */
export declare class ModelOutages {
    private readonly waiting;
    private readonly refusals;
    private readonly current;
    /**
     * Remember the model a child was switched to: until its first request there is
     * recorded, the host's own route for it still names the old one.
     * @param child - child session id.
     * @param model - `provider/model`.
     */
    switched(child: string, model: string): void;
    /**
     * The model a child was last switched to, if any.
     * @param child - child session id.
     */
    runsOn(child: string): string | undefined;
    /**
     * Record that a child's turn ended in an error. Only a model that cannot serve counts as having refused it.
     * @param outage - the child, its parent, the model, and the failure.
     */
    record(outage: Outage): void;
    /**
     * The child's failure waiting for an answer, if any.
     * @param child - child session id.
     */
    get(child: string): Outage | undefined;
    /**
     * The models that refused a child since it last finished a turn.
     * @param child - child session id.
     */
    refused(child: string): ReadonlySet<string>;
    /**
     * Failures a parent has to answer, oldest first.
     * @param parent - parent session id.
     * @param now - epoch milliseconds.
     */
    pendingFor(parent: string, now?: number): Outage[];
    /**
     * The child is going again (switched, or resumed some other way): nothing waits for its parent.
     * @param child - child session id.
     */
    resolve(child: string): void;
    /**
     * The child finished a turn: its models may be tried again later.
     * @param child - child session id.
     */
    finished(child: string): void;
}
/**
 * The parent's runtime context for its children stopped by an error.
 * @param outages - the parent's waiting failures.
 * @param models - the models a child may run.
 * @param refusedOf - the models that refused a child.
 * @returns the context text, or '' when nothing waits.
 */
export declare function outageContext(outages: readonly Outage[], models: readonly ChildModel[], refusedOf: (child: string) => ReadonlySet<string>): string;
