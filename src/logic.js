export { memberColor, initial, esc, isAdult, formatRelativeDate } from "./shared.js";

/**
 * Whether `me` may manage elections and candidates — mirrors the server-side
 * `write_privileged_only` policy on oe_elections / oe_candidates, which is gated
 * by the configured "election officials" group (officials_group_id).
 *
 * MUST match the hub's privileged resolution exactly: privileged IFF the group
 * is configured, still exists, and the member is in it. There is NO "all adults"
 * fallback when the group is unset or dangling — the hub rejects every privileged
 * write in that state, so management stays disabled here too (otherwise every
 * action would be a silent 403). See __tests__/helpers/privileged-gate.mjs.
 *
 * @param {object|null} me
 * @param {Array}  groups
 * @param {string|null} officialsGroupId
 */
export function canManageElections(me, groups, officialsGroupId) {
  if (!me || !officialsGroupId) return false;
  const g = groups.find(g => g.id === officialsGroupId);
  return !!g && g.memberIds.includes(me.id);
}

/**
 * Derive the effective phase of an election by reconciling the stored status
 * with deadline timestamps.
 *
 * Voting is open only once an official has opened it: the hub takes ballots on
 * the stored `voting` status alone, so a passed nominations deadline leaves the
 * election "ready" (waiting for an official) and never reads as voting. An
 * election with no nominations phase is in "setup" until then, while officials
 * add its candidates. A passed voting deadline closes it from any of these, as
 * the hub refuses ballots from then on.
 *
 * @returns {"setup"|"nominations"|"ready"|"voting"|"closed"|"certified"}
 */
export function electionPhase(election) {
  if (election.status === "certified") return "certified";
  if (election.status === "closed")    return "closed";

  const passed = (deadline) => !!deadline && new Date(deadline).getTime() <= Date.now();
  if (passed(election.voting_deadline)) return "closed";
  if (election.status !== "nominations") return "voting";
  if (Number(election.has_nominations ?? 1) === 0) return "setup";
  return passed(election.nominations_deadline) ? "ready" : "nominations";
}

/** Whether candidates are still being gathered: voting has not been opened. */
export function beforeVoting(phase) {
  return phase === "setup" || phase === "nominations" || phase === "ready";
}

/**
 * The election a link names. Links in the activity feed made before the
 * parameter was corrected say `election`.
 */
export function linkedElectionId(search) {
  const params = new URLSearchParams(search);
  return params.get("electionId") || params.get("election") || null;
}

/**
 * Human-readable countdown for a deadline ISO string.
 * Returns null if no deadline provided.
 */
export function deadlineLabel(isoString) {
  if (!isoString) return null;
  const diff = new Date(isoString).getTime() - Date.now();
  if (diff <= 0) return "Closed";
  const h = Math.floor(diff / 3_600_000);
  if (h < 1)  return "Closes soon";
  if (h < 24) return `Closes in ${h}h`;
  return `Closes in ${Math.ceil(diff / 86_400_000)}d`;
}

/**
 * Tally majority (plurality) votes.
 * ballotItems: array of { candidate_id, rank } — for majority, rank is always 1.
 * Returns { [candidateId]: count } for all candidates (0 if no votes).
 */
export function tallyMajority(candidates, ballotItems) {
  const counts = {};
  for (const c of candidates) counts[c.id] = 0;
  for (const item of ballotItems) {
    if (item.rank === 1 && item.candidate_id in counts) {
      counts[item.candidate_id]++;
    }
  }
  return counts;
}

/**
 * One round of IRV: count first-choice votes among non-eliminated candidates.
 * ballotItems: all items for this election, across all ballots.
 *   Each ballot's items have a unique ballot_id and are ordered by rank ascending.
 * eliminated: Set of candidate ids already eliminated.
 * Returns { [candidateId]: count } for active candidates only.
 */
export function runIRVRound(activeCandidateIds, ballotItems, eliminated) {
  // Group ballot items by ballot_id, sorted by rank
  const byBallot = {};
  for (const item of ballotItems) {
    if (!byBallot[item.ballot_id]) byBallot[item.ballot_id] = [];
    byBallot[item.ballot_id].push(item);
  }
  for (const items of Object.values(byBallot)) {
    items.sort((a, b) => a.rank - b.rank);
  }

  const counts = {};
  for (const id of activeCandidateIds) counts[id] = 0;

  for (const items of Object.values(byBallot)) {
    // First non-eliminated choice on this ballot
    const top = items.find(i => !eliminated.has(i.candidate_id) && i.candidate_id in counts);
    if (top) counts[top.candidate_id]++;
  }

  return counts;
}

/**
 * Full IRV (instant runoff) tally.
 * Returns { winner: candidateId|null, rounds: [{counts, eliminated: candidateId|null}] }
 * winner is null if no ballots were cast.
 */
export function tallyRankedChoice(candidates, ballotItems) {
  if (candidates.length === 0 || ballotItems.length === 0) {
    return { winner: null, rounds: [] };
  }

  // Pre-build and sort ballot groups once — reused across every IRV round
  const byBallot = {};
  for (const item of ballotItems) {
    if (!byBallot[item.ballot_id]) byBallot[item.ballot_id] = [];
    byBallot[item.ballot_id].push(item);
  }
  const ballotEntries = Object.values(byBallot);
  for (const items of ballotEntries) items.sort((a, b) => a.rank - b.rank);

  const totalBallots = ballotEntries.length;
  if (totalBallots === 0) return { winner: null, rounds: [] };

  const active = new Set(candidates.map(c => c.id));
  const eliminated = new Set();
  const rounds = [];

  while (active.size > 0) {
    // Count first-choice votes using pre-sorted entries (no per-round rebuild)
    const counts = {};
    for (const id of active) counts[id] = 0;
    for (const items of ballotEntries) {
      const top = items.find(i => !eliminated.has(i.candidate_id) && i.candidate_id in counts);
      if (top) counts[top.candidate_id]++;
    }
    const totalVotes = Object.values(counts).reduce((s, n) => s + n, 0);

    // Find winner (majority)
    for (const [id, count] of Object.entries(counts)) {
      if (count > totalBallots / 2) {
        rounds.push({ counts, eliminated: null });
        return { winner: id, rounds };
      }
    }

    // Only one candidate left — they win by default
    if (active.size === 1) {
      rounds.push({ counts, eliminated: null });
      return { winner: [...active][0], rounds };
    }

    // Eliminate the candidate(s) with the fewest votes
    const minCount = Math.min(...Object.values(counts));
    const toEliminate = Object.entries(counts)
      .filter(([, c]) => c === minCount)
      .map(([id]) => id);

    // If all remaining candidates are tied — no clear winner
    if (toEliminate.length === active.size) {
      rounds.push({ counts, eliminated: null });
      return { winner: null, rounds };
    }

    // Eliminate one at a time (alphabetical by id for determinism in ties)
    toEliminate.sort();
    const loser = toEliminate[0];
    eliminated.add(loser);
    active.delete(loser);
    rounds.push({ counts, eliminated: loser });
  }

  return { winner: null, rounds };
}

/**
 * Derive the winning candidate id for a completed election.
 * Returns null if no votes or a tie.
 */
export function winnerId(election, candidates, ballotItems) {
  if (candidates.length === 0 || ballotItems.length === 0) return null;
  if (election.voting_method === "ranked_choice") {
    return tallyRankedChoice(candidates, ballotItems).winner;
  }
  const counts = tallyMajority(candidates, ballotItems);
  const sorted = Object.entries(counts).sort(([, a], [, b]) => b - a);
  if (sorted.length === 0 || sorted[0][1] === 0) return null;
  // Tie: two or more candidates share the top count
  if (sorted.length > 1 && sorted[0][1] === sorted[1][1]) return null;
  return sorted[0][0];
}

/** Page size used when walking the hub's paginated ballot-results endpoint. */
export const BALLOT_PAGE_SIZE = 500;

/**
 * Fetch every ballot item for an election, following the hub's pagination.
 *
 * The endpoint pages over ballot ITEMS, and a ranked election has one item per
 * candidate ranked per ballot — 60 voters over 10 candidates is 600 items, well
 * past one page, while ballot_count is only 60. Tallying a single page would
 * silently name the wrong winner, so every page is walked before tabulating.
 *
 * `fetchPage(query)` returns the parsed { ok, body } of one request.
 */
export async function loadAllBallotItems(electionId, fetchPage, pageSize = BALLOT_PAGE_SIZE) {
  const items = [];
  let ballotCount = 0;
  for (let offset = 0; ; offset += pageSize) {
    const query = `session_id=${encodeURIComponent(electionId)}&limit=${pageSize}&offset=${offset}`;
    const { ok, body } = await fetchPage(query);
    if (!ok) throw new Error(body?.error ?? "Unable to load election results");
    const rows = body?.rows ?? [];
    items.push(...rows);
    ballotCount = Number(body?.ballot_count ?? 0);
    if (!body?.has_more || rows.length === 0) break;
  }
  return { items, ballotCount };
}

/**
 * Fields the in-app search matches against (see hub-sdk `searchMatch`).
 * The office and term label are what an election is looked up by —
 * "who stood for treasurer in 2025" is the office plus the term.
 */
export function searchableFields(item) {
  return [item.title, item.office, item.term_label];
}

/**
 * Project a stored deadline onto the bare `yyyy-mm-dd` the calendar's
 * `create_event` takes, or "" when there is nothing usable to project.
 *
 * Deadlines are written from a `datetime-local` input, so they arrive as
 * `YYYY-MM-DDTHH:MM` — household-LOCAL, never UTC (see 004_deadlines_plaintext).
 * Re-parsing one through `new Date()` to reformat it would drag it through the
 * device's zone and can land the entry a day either side of the deadline, so the
 * date part is taken as text and never re-interpreted. Already-date-only values
 * pass straight through: older rows and any hand-written deadline are stored that
 * way, and both shapes have to reach the calendar as the same day.
 *
 * "" rather than null because the caller treats it as "there is no calendar
 * entry to make" — and an empty `event_date` is exactly what fails an automation
 * run with `missing required param`, which is what the guard exists to prevent.
 */
export function deadlineCalendarDate(deadline) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/.exec(String(deadline ?? "").trim());
  return m ? m[1] : "";
}

/** How a voting method reads in prose the household did not choose from a radio. */
function votingMethodLabel(method) {
  return method === "ranked_choice" ? "ranked-choice (IRV)" : "majority";
}

/**
 * Title of the calendar entry an opened election puts on the org calendar.
 * Names the office, because a calendar full of "Voting closes" says nothing
 * about which seat is being filled.
 */
export function votingReviewTitle(election) {
  const office = String(election?.office ?? "").trim();
  return office ? `${office} — voting closes` : "Officer election — voting closes";
}

/**
 * Second line of that entry: which method decides it, so a member reading the
 * calendar knows whether they are picking one name or ranking a list before
 * they open the app. Deliberately carries no candidate names — the entry rides
 * the household ICS feed out to Google/Apple, and who stood for office is not
 * something to hand an external calendar service.
 */
export function votingReviewSummary(election) {
  return `Ballots close for ${String(election?.office ?? "this office").trim() || "this office"} · ${votingMethodLabel(election?.voting_method)} vote`;
}

// ── Retry after a lost response (app-template guide) ─────────────────────────

/**
 * Whether a failed create's answer leaves its outcome unknown — no status, a
 * 400, or a 5xx other than 507 — so the page reads the row back by its pinned
 * id. A `UNIQUE_CONSTRAINT` answer is a 400 too: the usual retry of a create
 * that landed collides on its own pinned id. Only finding the row under that
 * id says it landed.
 */
export function outcomeUnknown(e) {
  if (e?.code === "UNIQUE_CONSTRAINT" || /UNIQUE constraint failed/i.test(String(e?.message ?? ""))) return true;
  const status = Number(e?.status) || 0;
  return status === 0 || status === 400 || (status >= 500 && status !== 507);
}

/**
 * Whether a stored row differs from what the form holds now, over the form's
 * own fields only, compared as text with a missing value as empty.
 */
export function storedDiffers(row, fields) {
  return Object.keys(fields).some((k) => String(row?.[k] ?? "") !== String(fields[k] ?? ""));
}

export const SAVED_AS_FIRST = "Saved as first entered — check it and update what changed.";

/** Whether a failed write was refused as a duplicate (by code, or the hub's text while production lags). */
export function isDuplicate(e) {
  return e?.code === "UNIQUE_CONSTRAINT" || /UNIQUE constraint failed/i.test(String(e?.message ?? ""));
}

/**
 * The line a failed write shows ("Refused, gone, or failed" in the app-template
 * guide): "try again" only when retrying can work. `action` and `thing` are the
 * app's own words. `found` is the caller's re-read after a write that changed
 * nothing: false = the row is gone, true = it is still there, null = the
 * re-read failed. A row still there after a plain `WHERE id = ?` write means
 * the row policy refused it; only a `guarded` write (one with a state
 * condition) can have been "changed by someone else". Decided from the error's
 * `status` / `code`, never from the hub's or the browser's text.
 */
export function failureLine(e, { action, thing, found, guarded = false } = {}) {
  if (e?.forUser) return e.message;
  if (isDuplicate(e)) return `That ${thing} already exists.`;
  if (e?.status === 403 || (found === true && !guarded)) return `You don’t have permission to ${action}.`;
  if (e?.status === 507) return "The household’s storage is full — free up space first.";
  if (e?.status === 429) return "Too many tries — wait a minute and try again.";
  if (found === null) return `Couldn’t ${action} — try again.`;
  if (found === false || (found === undefined && e?.status === 404)) return `This ${thing} has been removed.`;
  if (found === true || e?.status === 409) return `This ${thing} was changed by someone else — check it first.`;
  return `Couldn’t ${action} — try again.`;
}

// ── What each action writes ──────────────────────────────────────────────────

/** Why the create form cannot be saved, or "". Deadlines are `datetime-local` values. */
export function electionFormError({ title, office, hasNominations, nominationsDeadline, votingDeadline }) {
  if (!title)  return "Please enter a title.";
  if (!office) return "Please enter an office.";
  if (!votingDeadline) return "Please set a voting deadline.";
  if (hasNominations && !nominationsDeadline) return "Please set a nominations deadline.";
  if (hasNominations && new Date(nominationsDeadline) >= new Date(votingDeadline)) {
    return "Voting deadline must be after nominations deadline.";
  }
  return "";
}

/** The stored form of what the create form holds, for comparing with a row read back. */
export function electionFields(data) {
  return {
    title: data.title, office: data.office, voting_method: data.votingMethod,
    has_nominations: data.hasNominations ? 1 : 0, nominations_deadline: data.nominationsDeadline || null,
    voting_deadline: data.votingDeadline, term_label: data.termLabel,
  };
}

/**
 * The new election's row. It always starts before voting, with or without a
 * nominations phase: a ballot needs candidates, and officials add them first.
 */
export function createElectionStatement({ id, data, createdBy, createdAt }) {
  return {
    sql: `INSERT INTO app_officer_elections__oe_elections (id, title, office, voting_method, has_nominations, nominations_deadline, voting_deadline, status, term_label, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [id, data.title, data.office, data.votingMethod, data.hasNominations ? 1 : 0,
     data.nominationsDeadline || null, data.votingDeadline,
     "nominations", data.termLabel, createdBy, createdAt],
  };
}

/** The notification a new election sends. */
export function electionCreatedNotice(data) {
  return {
    title: `New election: ${data.office}`,
    body: `A new officer election has been created for ${data.office}. ${data.hasNominations ? "Nominations are now open." : "Voting will open once the candidates are added."}`,
  };
}

/** Members who can still be nominated: everyone not already a candidate. */
export function eligibleNominees(members, candidates) {
  const nominated = new Set(candidates.map(c => c.member_id));
  return members.filter(m => !nominated.has(m.id));
}

export function nominateStatement({ id, electionId, memberId, statement, nominatedBy, createdAt }) {
  return {
    sql: `INSERT INTO app_officer_elections__oe_candidates (id, election_id, member_id, statement, nominated_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    params: [id, electionId, memberId, statement, nominatedBy, createdAt],
  };
}

/**
 * Takes an election that opened with no candidates back to setup, so officials
 * can add them. Only from `voting`: a closed or certified one stays as it is.
 */
export function backToSetupStatement(electionId) {
  return {
    sql: `UPDATE app_officer_elections__oe_elections SET status = 'nominations' WHERE id = ? AND status = 'voting'`,
    params: [electionId],
  };
}

export function certifyStatement({ electionId, certifiedBy, certifiedAt }) {
  return {
    sql: `UPDATE app_officer_elections__oe_elections SET status = 'certified', certified_by = ?, certified_at = ? WHERE id = ?`,
    params: [certifiedBy, certifiedAt, electionId],
  };
}

/**
 * What `election.voting_opened` carries, or null when there is no usable
 * closing date and nothing should be published.
 *
 * Guarded on a usable date, and the guard covers the WHOLE publish rather than
 * just the date fields. `election.voting_opened` is the calendar-bearing event
 * — there is no second event carrying this transition — and the calendar's
 * `create_event` requires `event_date`, which an ABSENT payload field fails on
 * exactly as an empty one does (`missing required param`). So omitting the
 * fields would buy nothing but a guaranteed-failing automation run against a
 * per-day rate limit. Opening voting still works and still notifies: the push
 * is a separate call and is not gated by this at all.
 *
 * In practice unreachable — `voting_deadline` is NOT NULL and the create form
 * refuses a blank one — which is the point: it stays defensive, not a branch
 * the household can walk into.
 */
export function votingOpenedPayload(electionId, election) {
  const eventDate = deadlineCalendarDate(election?.voting_deadline);
  if (!eventDate) return null;
  return {
    // Steady identity for the calendar entry this becomes, so `election.certified`
    // can take that same entry back down. The event id is fresh on every publish,
    // so it can only say "this is a fresh event", never "this is the election that
    // already has an entry". Namespaced by app because the key shares a column
    // with every other publisher's.
    source_ref_id: `officer-elections:${electionId}`,
    office: election?.office ?? "",
    voting_method: election?.voting_method ?? "majority",
    voting_deadline: eventDate,
    review_title: votingReviewTitle(election),
    summary: votingReviewSummary(election),
  };
}

/**
 * What `election.certified` carries. Certification is the moment the result
 * becomes official and readable by everyone, so the winner's member id is safe
 * to carry.
 */
export function electionCertifiedPayload(electionId, election, winMember) {
  return {
    // The SAME source_ref_id `election.voting_opened` announced with: this is
    // the retraction for the entry that event created. Once the result is
    // certified the closing date is spent, and an entry that stays up reads
    // as a deadline the household still has to meet. A mismatch here would
    // silently retract nothing, so the two strings must be built the same way.
    source_ref_id: `officer-elections:${electionId}`,
    office: election?.office ?? "",
    winner_member_id: winMember?.id ?? null,
  };
}

/** The certification notification's text; no winner's name when nobody won. */
export function certifiedNoticeBody(election, winnerName) {
  return `Results for ${election?.office ?? "officer election"} have been certified.${winnerName ? ` Winner: ${winnerName}.` : ""}`;
}

// ── Ballots ──────────────────────────────────────────────────────────────────

/** The items of a ranked ballot: first in the list is first choice. */
export function rankedBallotItems(rankedCandidateIds) {
  return rankedCandidateIds.map((cid, i) => ({ candidate_id: cid, rank: i + 1 }));
}

/** Move one candidate up (-1) or down (1) a ranking, in place. False when it cannot move. */
export function moveInRanking(ranking, cid, dir) {
  const idx = ranking.indexOf(cid);
  if (idx < 0) return false;
  const newIdx = idx + dir;
  if (newIdx < 0 || newIdx >= ranking.length) return false;
  [ranking[idx], ranking[newIdx]] = [ranking[newIdx], ranking[idx]];
  return true;
}

/**
 * This app's line for the hub's reasons for turning a ballot away (already
 * voted, voting closed) — ones the voter can act on — or "" for any other
 * failure.
 */
export function ballotRefusalLine(status, body) {
  if (body?.already_voted === true) return "You’ve already voted in this election.";
  if (status === 409) return "Voting is closed for this election.";
  return "";
}

/** Ballots may be read (and results shown) only once voting is over. */
export function resultsVisible(phase) {
  return phase === "closed" || phase === "certified";
}

/**
 * A candidate's name. Someone who has left the household keeps their candidacy
 * and their votes, but the name went with them. With no members at all the list
 * was not read, which says nothing about who has left.
 */
export function candidateName(member, members) {
  return member?.name ?? (members.length > 0 ? "Former member" : "Unknown");
}

// ── Results ──────────────────────────────────────────────────────────────────

/** A share as a whole percentage, 0 when there is nothing to share. */
export function percent(count, total) {
  return total > 0 ? Math.round((count / total) * 100) : 0;
}

/**
 * A majority election's result: the winner (null for a tie or no votes) and
 * the candidates most votes first, each with its votes, its share of the
 * ballots and its bar against the leader.
 */
export function majorityResults(candidates, ballotItems, ballotCount) {
  const counts  = tallyMajority(candidates, ballotItems);
  const sorted  = Object.entries(counts).sort(([, a], [, b]) => b - a);
  const win     = sorted.length > 0 && sorted[0][1] > 0 && (sorted.length < 2 || sorted[0][1] !== sorted[1][1]) ? sorted[0][0] : null;
  const maxVotes = Math.max(...Object.values(counts), 1);
  const sortedCandidates = [...candidates].sort((a, b) => (counts[b.id] ?? 0) - (counts[a.id] ?? 0));
  return {
    win,
    rows: sortedCandidates.map(c => {
      const v = counts[c.id] ?? 0;
      return { candidate: c, votes: v, pct: percent(v, ballotCount), barPct: Math.round((v / maxVotes) * 100), isWin: c.id === win };
    }),
  };
}

/** One runoff round's candidates with their votes and share of that round's votes. */
export function roundRows(round) {
  const total = Object.values(round.counts).reduce((s, n) => s + n, 0);
  return Object.entries(round.counts).map(([cid, count]) => ({ candidateId: cid, count, pct: percent(count, total) }));
}

/** Elections with their phase, split for the list's two tabs: certified ones are completed. */
export function electionsByTab(elections) {
  // Compute phase once per election — avoid 3× calls per card (filter×2 + render)
  const withPhase = elections.map(e => ({ election: e, phase: electionPhase(e) }));
  return {
    active: withPhase.filter(x => x.phase !== "certified"),
    completed: withPhase.filter(x => x.phase === "certified"),
  };
}
