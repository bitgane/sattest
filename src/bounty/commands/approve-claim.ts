import * as vscode from 'vscode';
import { showError, showInfo, showWarning } from '../../util/notify.js';
import {
  BountyInfo,
  ClaimInfo,
  ClaimStatus,
  claimStatusApproved,
  claimStatusApproving,
  claimStatusPending,
  isNeedsConfirmation,
} from '../bounty.types.js';
import { removeParentLabelFromTestId } from '../../test/test-item.util.js';
import { getNostrUserPubkey } from '../../state.js';
import { getNwcStatus } from '../../api/nwc.api.js';
import {
  announceBounty,
  approveClaim,
  getPendingClaims,
  readClaimPayoutAddress,
  resolveHeldClaim,
} from '../bounty-store.js';
import { announcementsEnabled } from '../../api/nostr-protocol.js';
import {
  evidenceIcon,
  evidenceLabel,
  describeTopCommit,
  showClaimDiff,
  evidenceDetailLine,
} from '../claim-evidence.js';
import {
  verifyClaimTrailers,
  fetchAllRemotes,
  hasRemotes,
  type ClaimEvidence,
  type ClaimEvidenceResult,
} from '../../git/claim-trailer.js';

export const approveClaimCommand = (
  bounties: Map<string, BountyInfo>,
  onBountiesChangedEmitter: vscode.EventEmitter<void>
) => {
  // Approvals in flight, keyed by bounty id. The signer round-trip + NWC payout
  // can take many seconds, during which the "✅ Approve Claim" lens stays
  // clickable — a second click used to fire a second /approve that landed after
  // the first, surfacing a contradictory "Claim is not pending" failure toast
  // next to the success. Guarding here stops the duplicate request at the source.
  const inFlight = new Set<string>();

  return vscode.commands.registerCommand('sattest.approveClaim', async (test?: vscode.TestItem) => {
    if (!test || !test.id) {
      showError('No test selected');
      return;
    }

    let bounty = bounties.get(test.id.trim()) as BountyInfo;
    if (!bounty && test.parent) {
      const testId = removeParentLabelFromTestId(test);
      bounty = bounties.get(testId) as BountyInfo;
    }
    if (!bounty) {
      showError('Bounty not found');
      return;
    }
    const userNostrPubkey = await getNostrUserPubkey();
    if (bounty.creatorId !== userNostrPubkey) {
      showError('Not authorized to approve this claim');
      return;
    }

    // Ignore a second click while an approval for this bounty is already
    // running (the payout can take a while — see `inFlight` above).
    if (inFlight.has(bounty.id)) {
      showInfo('This claim is already being approved…');
      return;
    }
    // Taken before the first await, not after the confirmation: a double-click
    // on the lens used to queue two confirmation dialogs, and confirming both
    // ran two payouts side by side.
    inFlight.add(bounty.id);
    try {
      await approveWithGuardHeld(bounty, test);
    } finally {
      inFlight.delete(bounty.id);
    }
  });

  async function approveWithGuardHeld(bounty: BountyInfo, test: vscode.TestItem): Promise<void> {
    // Fetch the open claims fresh from the relays before showing the
    // confirmation dialog. This serves three purposes:
    //   1. Transparency — the creator sees who is being paid, and which LNURL
    //      receives the funds.
    //   2. Choice — claims are open to anyone, so a bounty can have several.
    //      The creator identifies their contributor out-of-band, so only they
    //      can say which claim is the right one. Picking "the newest" for them
    //      is what let an attacker file a late claim and be paid instead.
    //   3. Claim binding — the payout is bound to the exact claim event the
    //      creator reviewed, so a claim replaced in the interim is refused
    //      rather than silently paid.
    const pendingClaims = await getPendingClaims(bounty);
    if (pendingClaims.length === 0) {
      showError(
        'Could not retrieve claim details — the claim may have already been approved or removed.'
      );
      return;
    }

    if (!(await ensureWalletConnected())) {
      return;
    }

    const chosen = await pickClaim(bounty.id, pendingClaims);
    if (!chosen) {
      return;
    }
    const pendingClaim = chosen.claim;

    // Reflect a resolved payout on the claim the creator actually chose.
    //
    // These writes used to target `bounty.claims[0]`. The cached listing is
    // ordered newest-first and a bounty can hold several open claims, so index 0
    // is whoever filed last — not necessarily the claim being paid. Approving
    // the second of three claims therefore stamped an unrelated claim as
    // approved, and the lens rendered that wrong state until the next fetch.
    const setChosenClaimStatus = (status: ClaimStatus) => {
      const claims = (bounty.claims ??= []);
      const target = claims.find((c) => c.id === pendingClaim.id);
      if (target) {
        target.status = status;
        return;
      }
      // The cached listing predates this claim. Insert it rather than leaving
      // the lens showing a stale state.
      claims.unshift({ ...pendingClaim, status });
    };

    const destinationLine = await payoutDestination(pendingClaim);
    if (
      !(await confirmPayout(bounty, test.label, pendingClaim, chosen.result, destinationLine))
    ) {
      return;
    }

    try {
      const result = await approveClaim(bounty, pendingClaim, bounty.amountSats);
      if (result === 'claimant-changed') {
        // The claim changed under us between review and approve (a
        // new claim landed, or this one isn't the claimant we named). The user
        // has already seen the reason; re-open the picker rather than paying.
        onBountiesChangedEmitter.fire();
        return;
      }
      if (!result) {
        // approveClaim() handles its own error toast (e.g. the wallet's error
        // with the real NWC failure reason) and returns null. Bail here so we
        // don't also show a contradictory "payout triggered" success toast.
        return;
      }

      if (result === 'in-progress') {
        // Another approve (e.g. a second VS Code window) is handling this claim
        // right now. Not our success to claim, not a failure either.
        showInfo('This claim is already being approved…');
        return;
      }

      if (result === 'outcome-unknown') {
        // The payout request reached the wallet but no confirmation came back.
        // It may well have been paid, so this is explicitly NOT reported as a
        // failure — telling the creator it failed would push them to resend and
        // pay the claimant twice. The claim stays held and is reconciled
        // against the wallet on the next approve.
        showWarning(
          'Couldn\'t confirm this payout — your wallet may have already sent it. ' +
            'The claim is on hold so it can\'t be paid twice. Don\'t resend from ' +
            'your wallet; click the "Payout Processing" lens in a minute to re-check.'
        );
        // Reflect the on-hold state so the lens stops offering Approve.
        setChosenClaimStatus(claimStatusApproving);
        bounties.set(test.id, bounty);
        onBountiesChangedEmitter.fire();
        return;
      }

      if (isNeedsConfirmation(result)) {
        // No wallet Sattest can reach is able to say what happened (the
        // payout came from another wallet or device, or its invoice expired
        // unreported), so re-checking would loop forever. Only the creator,
        // looking at their own wallet history, can settle this. The modal has
        // to be blunt: both answers carry a real cost, and Cancel (leave it
        // held) is the safe default.
        const choice = await showWarning(
          `Did your wallet send the ${bounty.amountSats} sats for this claim?`,
          {
            modal: true,
            detail:
              `Sattest can't tell. ${result.detail}\n\n` +
              'Check the sending wallet\'s history for an outgoing payment of ' +
              `${bounty.amountSats} sats (or ask the claimant whether it arrived), then choose:\n\n` +
              '• "It was paid" closes the claim out. No further payment is made.\n' +
              '• "It was NOT paid" unlocks the claim so you can pay it from your ' +
              'current wallet — if it actually did go through, that pays twice.\n\n' +
              'Cancel leaves the claim on hold, which is safe.',
          },
          'It was paid',
          'It was NOT paid'
        );

        if (choice !== 'It was paid' && choice !== 'It was NOT paid') {
          return;
        }

        const resolved = await resolveHeldClaim(
          bounty,
          choice === 'It was paid' ? 'paid' : 'not-paid'
        );
        if (!resolved) {
          return;
        }

        setChosenClaimStatus(
          choice === 'It was paid' ? claimStatusApproved : claimStatusPending
        );
        bounties.set(test.id, bounty);
        onBountiesChangedEmitter.fire();

        showInfo(
          choice === 'It was paid'
            ? 'Claim closed out as paid. No further payment was sent.'
            : 'Claim unlocked — run Approve Claim again to pay it from your current wallet.'
        );
        return;
      }

      // Fresh success, or the network shows it was already paid (a duplicate
      // that raced us). Either way the claim is approved and paid — reflect
      // that locally and show the success toast, never a failure.
      setChosenClaimStatus(claimStatusApproved);
      if (typeof result === 'object') {
        // The updated bounty (needs-confirmation already returned above).
        bounty.status = result.status;
        bounty.active = result.active;
        bounty.payout = result.payout;
        bounty.eventId = result.eventId;
        bounty.eventCreatedAt = result.eventCreatedAt;
      }
      bounties.set(test.id, bounty);
      onBountiesChangedEmitter.fire();

      showInfo(
        result === 'already-approved'
          ? 'This claim was already approved — payout completed.'
          : 'Claim approved – payout sent from your wallet!'
      );

      // A public payout announcement needs both parties' consent: the
      // claimant's (recorded on their claim) and the creator's (asked now).
      if (typeof result === 'object' && announcementsEnabled() && pendingClaim.publicConsent) {
        const share = await showInfo(
          'The claimant agreed to a public payout announcement. Announce this payout on Nostr? ' +
            'This makes the test name, amount, repository and the claimant\'s Nostr key public.',
          'Announce publicly',
          'Keep private'
        );
        if (share === 'Announce publicly') {
          await announceBounty(bounty, 'payout', pendingClaim.claimantPubkey);
        }
      }
    } catch (err) {
      showError(`Approval error: ${err}`);
    }
  }
};

/**
 * Bounties pay out from the creator's own Lightning wallet, which this
 * extension talks to directly. Without a connected wallet nothing can be paid,
 * so prompt the creator to connect one first.
 *
 * Checked before any question about the claim: this used to run after the
 * payout confirmation, so the creator was told their wallet was missing only
 * after they had already said "pay".
 */
async function ensureWalletConnected(): Promise<boolean> {
  let nwc = await getNwcStatus();
  if (!nwc.configured) {
    const choice = await showWarning(
      'Your Lightning wallet (NWC) isn\'t connected, so this payout can\'t be sent. Connect it to complete the approval.',
      'Connect Wallet',
      'Cancel'
    );
    if (choice !== 'Connect Wallet') {
      return false;
    }
    await vscode.commands.executeCommand('sattest.connectWallet');
    nwc = await getNwcStatus();
    if (!nwc.configured) {
      showWarning(
        'Lightning wallet still not connected — claim not approved.'
      );
      return false;
    }
  }
  return true;
}

type ScoredClaim = { claim: ClaimInfo; result: ClaimEvidenceResult };

/**
 * Score every open claim by where its tagged commits live, offer to fetch when
 * none are found, and — when several people claimed — make the creator name
 * the recipient. Resolves undefined when the creator backs out.
 */
async function pickClaim(
  bountyId: string,
  pendingClaims: ClaimInfo[]
): Promise<ScoredClaim | undefined> {
  // Look up each claimant's trailer commits in local git. This is evidence
  // for the creator to read, not a verdict: teams differ, and "in your
  // branch" is the same answer whether they merged a fork's PR or simply
  // share a feature branch with the claimant.
  // One git pass for every claimant, off the extension host's thread.
  const scoreClaims = async () => {
    const evidence = await verifyClaimTrailers(
      bountyId,
      pendingClaims.map((c) => c.claimantPubkey).filter(Boolean)
    );
    return pendingClaims.map((claim) => ({
      claim,
      result:
        evidence.get(claim.claimantPubkey) ??
        ({ evidence: 'unknown', commits: [] } as ClaimEvidenceResult),
    }));
  };

  let scored = await scoreClaims();

  // Commits already in the creator's branch sort first — a helpful default
  // highlight, not a gate. Nothing below refuses to pay on this ordering.
  const rank: Record<ClaimEvidence, number> = {
    'in-history': 0,
    elsewhere: 1,
    absent: 2,
    unknown: 3,
  };
  const byEvidence = (
    a: { result: ClaimEvidenceResult },
    b: { result: ClaimEvidenceResult }
  ) => rank[a.result.evidence] - rank[b.result.evidence];
  scored.sort(byEvidence);

  // Nothing found anywhere, but there are remotes to ask — the commits may
  // simply not have arrived on this machine yet, which is the normal state
  // when reviewing a PR you haven't fetched. Offer to go get them rather
  // than telling the creator their workflow is wrong.
  //
  // Only worth asking when several people claimed: tagging is optional, and a
  // single untagged claim needs no telling apart from anyone else's.
  if (
    scored.length > 1 &&
    scored.every((s) => s.result.evidence === 'absent') &&
    (await hasRemotes())
  ) {
    const choice = await showInfo(
      'No commit in this repo carries this claimant\'s key yet. Fetch from your remotes and re-check?',
      'Fetch and re-check',
      'Continue anyway'
    );
    if (choice === 'Fetch and re-check') {
      const fetched = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Sattest: fetching…' },
        async () => fetchAllRemotes()
      );
      if (fetched) {
        scored = await scoreClaims();
        scored.sort(byEvidence);
      }
    } else if (choice !== 'Continue anyway') {
      return undefined; // dismissed → approve nothing
    }
  }

  let chosen = scored[0];
  if (scored.length > 1) {
    // More than one person has claimed this bounty. Never guess — make the
    // creator name the recipient. The pubkey is the stable identifier here;
    // the LNURL may be hidden, and is attacker-chosen either way.
    const picked = await vscode.window.showQuickPick(
      scored.map((s) => ({
        label: s.claim.claimantPubkey
          ? `${evidenceIcon(s.result.evidence)} ${s.claim.claimantPubkey.slice(0, 16)}…${s.claim.claimantPubkey.slice(-8)}`
          : '$(question) Unknown claimant (legacy claim)',
        description: [
          evidenceLabel(s.result),
          s.claim.status === claimStatusApproving ? 'payout processing' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        detail: [
          describeTopCommit(s.result),
          // The address is encrypted to the creator; it is decrypted (one
          // signer request) only for the claim actually chosen.
          'payout address shown on the next step',
        ]
          .filter(Boolean)
          .join(' · '),
        // `claim` is the selection; `entry` carries the evidence alongside it
        // so the confirm dialog can show the commit without re-running git.
        claim: s.claim,
        entry: s,
      })),
      {
        title: `${scored.length} people have claimed this bounty — who are you paying?`,
        placeHolder: 'Match the commit against the work you reviewed',
        ignoreFocusOut: true,
      }
    );
    if (!picked) {
      return undefined; // dismissed → approve nothing
    }
    chosen = picked.entry;
  }
  return chosen;
}

/**
 * The destination line for the confirmation dialog. The claimant's payout
 * address is encrypted to the creator; decrypt it now so the creator can
 * eyeball where the sats go. If the signer can't decrypt it, say so — the
 * payout is still bound to this exact claim either way.
 */
async function payoutDestination(claim: ClaimInfo): Promise<string> {
  const lnurl = await readClaimPayoutAddress(claim);
  if (!lnurl) {
    return 'the claimant';
  }
  // Truncate a long LNURL so the creator can verify it without the full
  // string overwhelming the dialog. The claim binding is the real check.
  return lnurl.length > 50 ? `${lnurl.slice(0, 24)}…${lnurl.slice(-16)}` : lnurl;
}

/**
 * The one place a payout is confirmed. Resolves true only on an explicit yes.
 */
async function confirmPayout(
  bounty: BountyInfo,
  testLabel: string,
  claim: ClaimInfo,
  evidence: ClaimEvidenceResult,
  destinationLine: string
): Promise<boolean> {
  // A claim already in `approving` is one whose payout outcome was never
  // confirmed — the sats may or may not have left. Approving it again does
  // NOT pay blind: Sattest asks the wallet what happened first, and only
  // pays if the wallet confirms the earlier attempt failed. Say that, rather
  // than showing a "Send N sats" modal that misrepresents what the click does.
  const isRecheck = claim.status === claimStatusApproving;

  let confirmed: string | undefined;
  if (isRecheck) {
    confirmed = await showWarning(
      `Re-check this ${bounty.amountSats} sat payout with your wallet?`,
      {
        modal: true,
        detail:
          'Sattest couldn\'t confirm the last attempt. It will ask your wallet ' +
          'whether the payment went through, and only send again if your wallet ' +
          'confirms it did not.',
      },
      'Re-check Payout'
    );
  } else {
    // "Review changes" opens the claimant's patch, then gets out of the way.
    // A modal blocks the whole window, so reopening this dialog straight away
    // left the diff unreadable behind it — the only way to read it was to
    // cancel the approval. A non-modal notification keeps the decision one
    // click away instead, and choosing it comes back to this same dialog for
    // the same claim: nothing is refetched or re-picked, so the claim binding
    // below is unchanged. Reviewing the code is the whole point of the trailer
    // binding; this dialog stays the one place a payout is confirmed.
    const canReview = evidence.commits.length > 0;
    for (;;) {
      // Modal dialogs render VS Code's own Cancel button — passing an
      // explicit 'Cancel' item here used to show two of them. Dismissal
      // resolves to undefined, which the guard below treats as "don't approve".
      const actions = canReview
        ? ['Yes, Approve Payout', 'Review changes']
        : ['Yes, Approve Payout'];
      confirmed = await showWarning(
        `Send ${bounty.amountSats} sats to:\n${destinationLine}`,
        {
          modal: true,
          // The claimant pubkey is always shown, even when the payout address
          // is hidden. Hiding an *address* is a supported privacy choice;
          // hiding *who is being paid* from the payer left the creator with
          // nothing to check, which is what made a substituted claim
          // invisible at exactly the moment it mattered.
          //
          // The commit line goes here rather than behind a warning modal:
          // this is the moment the creator decides, and a commit subject they
          // recognise is worth more than any grade we could compute.
          detail:
            `Bounty: "${testLabel}"\n` +
            `Claimant: ${claim.claimantPubkey ?? 'unknown (legacy claim)'}\n` +
            evidenceDetailLine(evidence),
        },
        ...actions
      );
      if (confirmed !== 'Review changes') {
        break;
      }
      // When the diff couldn't be shown there's nothing behind the dialog to
      // read, so fall straight back to it.
      if (await showClaimDiff(evidence, claim.claimantPubkey)) {
        const next = await showInfo(
          `Reviewing the claim on "${testLabel}": ${bounty.amountSats} sats to ${destinationLine}.`,
          'Approve & Pay…',
          'Not now'
        );
        if (next !== 'Approve & Pay…') {
          return false; // reviewed and walked away → approve nothing
        }
      }
    }
  }

  return confirmed === (isRecheck ? 'Re-check Payout' : 'Yes, Approve Payout');
}
