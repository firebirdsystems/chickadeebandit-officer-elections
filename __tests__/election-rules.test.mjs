import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backToSetupStatement,
  ballotRefusalLine,
  beforeVoting,
  linkedElectionId,
  candidateName,
  certifiedNoticeBody,
  certifyStatement,
  createElectionStatement,
  deadlineLabel,
  electionCertifiedPayload,
  electionCreatedNotice,
  electionFields,
  electionFormError,
  electionPhase,
  electionsByTab,
  eligibleNominees,
  failureLine,
  isDuplicate,
  loadAllBallotItems,
  majorityResults,
  moveInRanking,
  nominateStatement,
  outcomeUnknown,
  percent,
  rankedBallotItems,
  resultsVisible,
  roundRows,
  runIRVRound,
  searchableFields,
  storedDiffers,
  tallyMajority,
  tallyRankedChoice,
  votingOpenedPayload,
  votingReviewSummary,
  winnerId,
} from "../src/logic.js";

const oneLine = ({ sql, params }) => ({ sql: sql.replace(/\s+/g, " "), params });

const A = { id: "a", member_id: "m-alex" };
const B = { id: "b", member_id: "m-blair" };
const C = { id: "c", member_id: "m-casey" };

/** One ballot per ranking, first choice first: votes(["a", "b"], ["b"]). */
const votes = (...rankings) => rankings.flatMap((ranking, i) =>
  ranking.map((candidate_id, r) => ({ ballot_id: `ballot-${i + 1}`, candidate_id, rank: r + 1 })));

describe("deadlines, on a fixed clock", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-05-10T12:00:00.000Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  it("a phase ends at its deadline, not a moment after", () => {
    const at = "2026-05-10T12:00:00.000Z", before = "2026-05-10T12:00:00.001Z";
    expect(electionPhase({ status: "voting", voting_deadline: at })).toBe("closed");
    expect(electionPhase({ status: "voting", voting_deadline: before })).toBe("voting");
    expect(electionPhase({ status: "nominations", nominations_deadline: before })).toBe("nominations");
  });

  it("nominations that are over wait for an official to open voting", () => {
    // The hub takes ballots on the stored `voting` status alone.
    const row = { status: "nominations", nominations_deadline: "2026-05-10T12:00:00.000Z", voting_deadline: "2026-05-20T12:00:00.000Z" };
    expect(electionPhase(row)).toBe("ready");
    expect(electionPhase({ ...row, status: "voting" })).toBe("voting");
    expect(electionPhase({ ...row, voting_deadline: "2026-05-10T12:00:00.000Z" })).toBe("closed");
  });

  it("an election without a nominations phase is in setup until voting opens", () => {
    const row = { status: "nominations", has_nominations: 0, nominations_deadline: null, voting_deadline: "2026-05-20T12:00:00.000Z" };
    expect(electionPhase(row)).toBe("setup");
    expect(electionPhase({ ...row, has_nominations: 1 })).toBe("nominations");
    expect(electionPhase({ ...row, status: "voting" })).toBe("voting");
  });

  it("candidates are gathered in every phase before voting, and in none after", () => {
    expect(["setup", "nominations", "ready", "voting", "closed", "certified"].map(beforeVoting)).toEqual([true, true, true, false, false, false]);
  });

  it("voting without a deadline stays open until an official closes it", () => {
    expect(electionPhase({ status: "voting", voting_deadline: null })).toBe("voting");
  });

  it("an official's close or certification stands whatever the deadlines say", () => {
    const later = { nominations_deadline: "2026-06-01T00:00:00Z", voting_deadline: "2026-06-02T00:00:00Z" };
    expect(electionPhase({ ...later, status: "closed" })).toBe("closed");
    expect(electionPhase({ ...later, status: "certified" })).toBe("certified");
  });

  it("counts whole hours under a day, then days rounded up", () => {
    expect(deadlineLabel("2026-05-10T12:00:00.000Z")).toBe("Closed");
    expect(deadlineLabel("2026-05-10T12:59:59.000Z")).toBe("Closes soon");
    expect(deadlineLabel("2026-05-10T13:00:00.000Z")).toBe("Closes in 1h");
    expect(deadlineLabel("2026-05-11T11:59:00.000Z")).toBe("Closes in 23h");
    expect(deadlineLabel("2026-05-11T12:00:00.000Z")).toBe("Closes in 1d");
    expect(deadlineLabel("2026-05-12T18:00:00.000Z")).toBe("Closes in 3d");
  });

  it("lists certified elections as completed and every other one as active, with its phase", () => {
    const open = { id: "e1", status: "voting", voting_deadline: "2026-05-11T12:00:00.000Z" };
    const lapsed = { id: "e2", status: "voting", voting_deadline: "2026-05-09T12:00:00.000Z" };
    const done = { id: "e3", status: "certified" };
    expect(electionsByTab([open, done, lapsed])).toEqual({
      active: [{ election: open, phase: "voting" }, { election: lapsed, phase: "closed" }],
      completed: [{ election: done, phase: "certified" }],
    });
  });
});

describe("secrecy: when ballots may be read", () => {
  it("is only after voting is over", () => {
    expect(resultsVisible("nominations")).toBe(false);
    expect(resultsVisible("voting")).toBe(false);
    expect(resultsVisible(null)).toBe(false);
    expect(resultsVisible("closed")).toBe(true);
    expect(resultsVisible("certified")).toBe(true);
  });

  it("no event or notice about an open election names a candidate", () => {
    const election = { office: "Treasurer", voting_method: "majority", voting_deadline: "2026-05-12T18:00", candidates: ["Alex"] };
    expect(JSON.stringify(votingOpenedPayload("e1", election))).not.toContain("Alex");
  });
});

describe("creating an election", () => {
  const form = {
    title: "President 2026", office: "President", votingMethod: "ranked_choice", hasNominations: true,
    nominationsDeadline: "2026-05-01T18:00", votingDeadline: "2026-05-08T18:00", termLabel: "2026",
  };
  const by = { id: "e1", createdBy: "m-official", createdAt: "2026-04-01T00:00:00.000Z" };

  it("needs a title, an office and deadlines in order", () => {
    expect(electionFormError(form)).toBe("");
    expect(electionFormError({ ...form, title: "" })).toBe("Please enter a title.");
    expect(electionFormError({ ...form, office: "" })).toBe("Please enter an office.");
    expect(electionFormError({ ...form, votingDeadline: "" })).toBe("Please set a voting deadline.");
    expect(electionFormError({ ...form, nominationsDeadline: "" })).toBe("Please set a nominations deadline.");
    expect(electionFormError({ ...form, nominationsDeadline: "2026-05-09T18:00" })).toBe("Voting deadline must be after nominations deadline.");
    expect(electionFormError({ ...form, nominationsDeadline: form.votingDeadline })).toBe("Voting deadline must be after nominations deadline.");
  });

  it("ignores the hidden nominations deadline when there is no nominations phase", () => {
    expect(electionFormError({ ...form, hasNominations: false, nominationsDeadline: "" })).toBe("");
    expect(electionFormError({ ...form, hasNominations: false, nominationsDeadline: "2026-05-09T18:00" })).toBe("");
  });

  it("starts in nominations when it has them", () => {
    expect(oneLine(createElectionStatement({ ...by, data: form }))).toEqual({
      sql: "INSERT INTO app_officer_elections__oe_elections (id, title, office, voting_method, has_nominations, nominations_deadline, voting_deadline, status, term_label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: ["e1", "President 2026", "President", "ranked_choice", 1, "2026-05-01T18:00", "2026-05-08T18:00", "nominations", "2026", "m-official", "2026-04-01T00:00:00.000Z"],
    });
  });

  it("waits for its candidates, with no nominations deadline, when it has none", () => {
    expect(createElectionStatement({ ...by, data: { ...form, hasNominations: false, nominationsDeadline: "" } }).params)
      .toEqual(["e1", "President 2026", "President", "ranked_choice", 0, null, "2026-05-08T18:00", "nominations", "2026", "m-official", "2026-04-01T00:00:00.000Z"]);
  });

  it("compares a row read back with the form field by field", () => {
    const stored = {
      id: "e1", title: "President 2026", office: "President", voting_method: "ranked_choice", has_nominations: 1,
      nominations_deadline: "2026-05-01T18:00", voting_deadline: "2026-05-08T18:00", term_label: "2026", status: "nominations",
    };
    expect(storedDiffers(stored, electionFields(form))).toBe(false);
    for (const edit of [
      { title: "x" }, { office: "x" }, { votingMethod: "majority" }, { hasNominations: false },
      { nominationsDeadline: "" }, { votingDeadline: "2026-05-09T18:00" }, { termLabel: "" },
    ]) {
      expect(storedDiffers(stored, electionFields({ ...form, ...edit })), JSON.stringify(edit)).toBe(true);
    }
    // No nominations: the blank deadline matches the stored NULL.
    expect(storedDiffers({ ...stored, has_nominations: 0, nominations_deadline: null },
      electionFields({ ...form, hasNominations: false, nominationsDeadline: "" }))).toBe(false);
    expect(storedDiffers(undefined, { title: "x" })).toBe(true);
  });

  it("tells members what they can do now", () => {
    expect(electionCreatedNotice(form)).toEqual({
      title: "New election: President",
      body: "A new officer election has been created for President. Nominations are now open.",
    });
    expect(electionCreatedNotice({ ...form, hasNominations: false }).body)
      .toBe("A new officer election has been created for President. Voting will open once the candidates are added.");
  });
});

describe("an election opened with no candidates", () => {
  it("goes back to setup only from voting", () => {
    expect(oneLine(backToSetupStatement("e1"))).toEqual({
      sql: "UPDATE app_officer_elections__oe_elections SET status = 'nominations' WHERE id = ? AND status = 'voting'", params: ["e1"],
    });
  });
});

describe("a link to an election", () => {
  it("names it, by the old parameter too", () => {
    expect(["?electionId=e1", "?election=e1", "?electionId=e1&election=e2", "?electionId=&election=e2", "", "?other=1"].map(linkedElectionId))
      .toEqual(["e1", "e1", "e1", "e2", null, null]);
  });
});

describe("nominating", () => {
  it("offers every member who is not already a candidate", () => {
    const members = [{ id: "m-alex" }, { id: "m-blair" }, { id: "m-drew" }];
    expect(eligibleNominees(members, [A, B])).toEqual([{ id: "m-drew" }]);
    expect(eligibleNominees(members, [])).toEqual(members);
  });

  it("records the nominee and who nominated them", () => {
    expect(oneLine(nominateStatement({
      id: "a", electionId: "e1", memberId: "m-alex", statement: "Hello", nominatedBy: "m-official", createdAt: "2026-04-02T00:00:00.000Z",
    }))).toEqual({
      sql: "INSERT INTO app_officer_elections__oe_candidates (id, election_id, member_id, statement, nominated_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      params: ["a", "e1", "m-alex", "Hello", "m-official", "2026-04-02T00:00:00.000Z"],
    });
  });
});

describe("a ranked ballot", () => {
  it("sends the list order as ranks from 1", () => {
    expect(rankedBallotItems(["c", "a"])).toEqual([{ candidate_id: "c", rank: 1 }, { candidate_id: "a", rank: 2 }]);
  });

  it("moves a candidate one place and refuses to move past either end", () => {
    const ranking = ["a", "b", "c"];
    expect(moveInRanking(ranking, "c", -1)).toBe(true);
    expect(ranking).toEqual(["a", "c", "b"]);
    expect(moveInRanking(ranking, "a", 1)).toBe(true);
    expect(ranking).toEqual(["c", "a", "b"]);
    expect(moveInRanking(ranking, "a", -1)).toBe(true); // to first choice
    expect(ranking).toEqual(["a", "c", "b"]);
    expect(moveInRanking(ranking, "c", -1)).toBe(true);
    expect(moveInRanking(ranking, "c", -1)).toBe(false);
    expect(moveInRanking(ranking, "b", 1)).toBe(false);
    expect(moveInRanking(ranking, "nobody", 1)).toBe(false);
    expect(ranking).toEqual(["c", "a", "b"]);
  });

  it("explains a refusal the voter can act on, and only those", () => {
    expect(ballotRefusalLine(409, { already_voted: true })).toBe("You’ve already voted in this election.");
    expect(ballotRefusalLine(409, { error: "Voting is not open" })).toBe("Voting is closed for this election.");
    expect(ballotRefusalLine(409, null)).toBe("Voting is closed for this election.");
    expect(ballotRefusalLine(500, { error: "D1_ERROR" })).toBe("");
    expect(ballotRefusalLine(400, { already_voted: "yes" })).toBe("");
  });
});

describe("a majority result", () => {
  it("lists candidates by votes, with shares of the ballots and bars against the leader", () => {
    const items = votes(["b"], ["b"], ["b"], ["a"], ["c"], ["c"]);
    expect(majorityResults([A, B, C], items, 6)).toEqual({
      win: "b",
      rows: [
        { candidate: B, votes: 3, pct: 50, barPct: 100, isWin: true },
        { candidate: C, votes: 2, pct: 33, barPct: 67, isWin: false },
        { candidate: A, votes: 1, pct: 17, barPct: 33, isWin: false },
      ],
    });
  });

  it("a tie at the top elects nobody, though a third candidate trails", () => {
    const items = votes(["a"], ["a"], ["b"], ["b"], ["c"]);
    const { win, rows } = majorityResults([C, A, B], items, 5);
    expect(win).toBeNull();
    expect(rows.map(r => [r.candidate.id, r.votes, r.isWin])).toEqual([["a", 2, false], ["b", 2, false], ["c", 1, false]]);
    expect(winnerId({ voting_method: "majority" }, [C, A, B], items)).toBeNull();
  });

  it("two candidates level elect nobody", () => {
    const { win, rows } = majorityResults([A, B], votes(["a"], ["b"]), 2);
    expect(win).toBeNull();
    expect(rows.map(row => row.isWin)).toEqual([false, false]);
  });

  it("a tie below the top does not stop the leader winning", () => {
    const items = votes(["a"], ["a"], ["b"], ["c"]);
    expect(majorityResults([B, C, A], items, 4).win).toBe("a");
    expect(winnerId({ voting_method: "majority" }, [B, C, A], items)).toBe("a");
  });

  it("nobody wins without a vote, even unopposed; one vote elects an unopposed candidate", () => {
    expect(majorityResults([A], [], 0)).toEqual({ win: null, rows: [{ candidate: A, votes: 0, pct: 0, barPct: 0, isWin: false }] });
    expect(majorityResults([A], votes(["a"]), 1).win).toBe("a");
    expect(winnerId({ voting_method: "majority" }, [A], votes(["a"]))).toBe("a");
    expect(winnerId({ voting_method: "majority" }, [A], votes(["gone"]))).toBeNull();
    expect(majorityResults([], [], 0)).toEqual({ win: null, rows: [] });
  });

  it("counts first choices only", () => {
    expect(tallyMajority([A, B], votes(["a", "b"], ["a", "b"]))).toEqual({ a: 2, b: 0 });
  });

  it("the shown winner and the certified winner are the same candidate", () => {
    const items = votes(["c"], ["c"], ["a"]);
    expect(majorityResults([A, B, C], items, 3).win).toBe(winnerId({ voting_method: "majority" }, [A, B, C], items));
  });

  it("gives 0% rather than dividing by no ballots", () => {
    expect(percent(0, 0)).toBe(0);
    expect(percent(1, 3)).toBe(33);
    expect(percent(3, 3)).toBe(100);
  });
});

describe("a candidate's name", () => {
  it("is their own, or says they have left, so a winner who left is not shown as a tie", () => {
    const members = [{ id: "m-alex", name: "Alex" }];
    expect(candidateName(members[0], members)).toBe("Alex");
    expect(candidateName(undefined, members)).toBe("Former member");
  });

  it("does not claim anybody left when the member list is empty", () => {
    expect(candidateName(undefined, [])).toBe("Unknown");
  });
});

describe("a ranked-choice result", () => {
  it("moves an eliminated candidate's ballots to their next choice", () => {
    // Round 1: a 2, b 2, c 1. c is out; that ballot moves to b, who has 3 of 5.
    const items = votes(["a", "b"], ["a", "b"], ["b", "a"], ["b", "a"], ["c", "b", "a"]);
    expect(tallyRankedChoice([A, B, C], items)).toEqual({
      winner: "b",
      rounds: [
        { counts: { a: 2, b: 2, c: 1 }, eliminated: "c" },
        { counts: { a: 2, b: 3 }, eliminated: null },
      ],
    });
  });

  it("certifies by the method the election was opened with, not by who led on first choices", () => {
    // First choices tie 2–2–1: no majority winner, but b wins the runoff.
    const items = votes(["a", "b"], ["a", "b"], ["b", "a"], ["b", "a"], ["c", "b", "a"]);
    expect(winnerId({ voting_method: "ranked_choice" }, [A, B, C], items)).toBe("b");
    expect(winnerId({ voting_method: "majority" }, [A, B, C], items)).toBeNull();
  });

  it("needs more than half: exactly half in round one elects nobody yet", () => {
    // a has 2 of 4. b and c tie for last; b goes first (by id), then c has 2: a dead heat.
    const items = votes(["a"], ["a"], ["b", "c"], ["c"]);
    expect(tallyRankedChoice([A, B, C], items)).toEqual({
      winner: null,
      rounds: [
        { counts: { a: 2, b: 1, c: 1 }, eliminated: "b" },
        { counts: { a: 2, c: 2 }, eliminated: null },
      ],
    });
  });

  it("the last one standing wins without a majority when other ballots run out", () => {
    // a 2, b 1, c 2 of 5. b's ballot names nobody else; a and c then tie.
    expect(tallyRankedChoice([A, B, C], votes(["a"], ["a"], ["b"], ["c"], ["c"])).winner).toBeNull();
    // a 2, b 1, c 1 of 4: b out, c out, a is left with 2 of 4.
    expect(tallyRankedChoice([A, B, C], votes(["a"], ["a"], ["b"], ["c"]))).toEqual({
      winner: "a",
      rounds: [
        { counts: { a: 2, b: 1, c: 1 }, eliminated: "b" },
        { counts: { a: 2, c: 1 }, eliminated: "c" },
        { counts: { a: 2 }, eliminated: null },
      ],
    });
  });

  it("removes one candidate a round when several tie for last, whatever order they were nominated in", () => {
    const items = votes(["a"], ["a"], ["b"], ["c"]);
    expect(tallyRankedChoice([C, B, A], items).rounds.map(r => r.eliminated)).toEqual(["b", "c", null]);
  });

  it("reads ranks, not the order the rows arrive in", () => {
    const items = votes(["a", "b"], ["a", "b"], ["b", "a"]).reverse();
    expect(tallyRankedChoice([A, B], items).winner).toBe("a");
    expect(runIRVRound(["a", "b"], items, new Set())).toEqual({ a: 2, b: 1 });
    expect(runIRVRound(["b"], items, new Set(["a"]))).toEqual({ b: 3 });
  });

  it("passes over a choice that is no longer a candidate", () => {
    expect(tallyRankedChoice([A, B], votes(["gone", "b"], ["b"], ["a"])).winner).toBe("b");
    expect(runIRVRound(["a", "b"], votes(["gone", "b"], ["gone"]), new Set())).toEqual({ a: 0, b: 1 });
  });

  it("has no rounds before any ballot, and none without candidates", () => {
    expect(tallyRankedChoice([A, B], [])).toEqual({ winner: null, rounds: [] });
    expect(tallyRankedChoice([], votes(["a"]))).toEqual({ winner: null, rounds: [] });
  });

  it("shows each round's shares of the ballots still counting", () => {
    expect(roundRows({ counts: { a: 2, b: 1 } })).toEqual([
      { candidateId: "a", count: 2, pct: 67 },
      { candidateId: "b", count: 1, pct: 33 },
    ]);
    expect(roundRows({ counts: { a: 0 } })).toEqual([{ candidateId: "a", count: 0, pct: 0 }]);
  });
});

describe("certifying", () => {
  const election = { office: "President", voting_method: "majority", voting_deadline: "2026-05-08T18:00" };

  it("records who certified and when", () => {
    expect(certifyStatement({ electionId: "e1", certifiedBy: "m-official", certifiedAt: "2026-05-09T00:00:00.000Z" })).toEqual({
      sql: "UPDATE app_officer_elections__oe_elections SET status = 'certified', certified_by = ?, certified_at = ? WHERE id = ?",
      params: ["m-official", "2026-05-09T00:00:00.000Z", "e1"],
    });
  });

  it("announces the winner, or no winner for a tie", () => {
    expect(electionCertifiedPayload("e1", election, { id: "m-alex", name: "Alex" }))
      .toEqual({ source_ref_id: "officer-elections:e1", office: "President", winner_member_id: "m-alex" });
    expect(electionCertifiedPayload("e1", undefined, null))
      .toEqual({ source_ref_id: "officer-elections:e1", office: "", winner_member_id: null });
    expect(certifiedNoticeBody(election, "Alex")).toBe("Results for President have been certified. Winner: Alex.");
    expect(certifiedNoticeBody(election, null)).toBe("Results for President have been certified.");
    expect(certifiedNoticeBody(undefined, null)).toBe("Results for officer election have been certified.");
  });

  it("takes down the calendar entry that opening put up: both carry one key", () => {
    const opened = votingOpenedPayload("e1", election);
    expect(opened).toEqual({
      source_ref_id: "officer-elections:e1", office: "President", voting_method: "majority", voting_deadline: "2026-05-08",
      review_title: "President — voting closes", summary: "Ballots close for President · majority vote",
    });
    expect(electionCertifiedPayload("e1", election, null).source_ref_id).toBe(opened.source_ref_id);
  });

  it("announces nothing for the calendar without a closing date", () => {
    expect(votingOpenedPayload("e1", { office: "President", voting_deadline: "" })).toBeNull();
    expect(votingOpenedPayload("e1", undefined)).toBeNull();
    expect(votingOpenedPayload("e1", { voting_deadline: "2026-05-08" })).toMatchObject({ office: "", voting_method: "majority" });
  });
});

describe("reading every ballot", () => {
  it("asks for the election by its encoded id, a page at a time", async () => {
    const queries = [];
    const pages = [{ rows: [{ n: 1 }, { n: 2 }], ballot_count: 3, has_more: true }, { rows: [{ n: 3 }], ballot_count: 3, has_more: false }];
    const result = await loadAllBallotItems("e 1&x", async (query) => { queries.push(query); return { ok: true, body: pages.shift() }; });
    expect(result).toEqual({ items: [{ n: 1 }, { n: 2 }, { n: 3 }], ballotCount: 3 });
    expect(queries).toEqual(["session_id=e%201%26x&limit=500&offset=0", "session_id=e%201%26x&limit=500&offset=500"]);
  });

  it("fails the whole read when a later page fails, rather than naming a winner from part of the ballots", async () => {
    const pages = [{ ok: true, body: { rows: [{ n: 1 }], ballot_count: 2, has_more: true } }, { ok: false, body: null }];
    await expect(loadAllBallotItems("e1", async () => pages.shift(), 1)).rejects.toThrow("Unable to load election results");
  });

  it("reads an empty answer as no ballots", async () => {
    expect(await loadAllBallotItems("e1", async () => ({ ok: true, body: null }))).toEqual({ items: [], ballotCount: 0 });
  });
});

describe("the rest", () => {
  it("searches the title, office and term", () => {
    expect(searchableFields({ title: "Annual", office: "Treasurer", term_label: "2026", status: "voting" })).toEqual(["Annual", "Treasurer", "2026"]);
  });

  it("puts nothing on the calendar for a deadline that only contains a date", () => {
    expect(votingOpenedPayload("e1", { office: "President", voting_deadline: "after 2026-05-08" })).toBeNull();
  });

  it("summarises a blank office without a gap", () => {
    expect(votingReviewSummary({ office: "  ", voting_method: "majority" })).toBe("Ballots close for this office · majority vote");
    expect(votingReviewSummary(undefined)).toBe("Ballots close for this office · majority vote");
  });

  it("reads back a create only when its outcome is unknown", () => {
    for (const status of [undefined, 0, 400, 500, 503, 508]) expect(outcomeUnknown({ status }), String(status)).toBe(true);
    for (const status of [401, 403, 404, 429, 507]) expect(outcomeUnknown({ status }), String(status)).toBe(false);
    expect(outcomeUnknown({ status: 409, code: "UNIQUE_CONSTRAINT" })).toBe(true);
    expect(outcomeUnknown({ status: 409, message: "UNIQUE constraint failed: x.id" })).toBe(true);
    expect(outcomeUnknown(undefined)).toBe(true);
  });

  it("knows a duplicate by the hub's code or its text", () => {
    expect(isDuplicate({ code: "UNIQUE_CONSTRAINT" })).toBe(true);
    expect(isDuplicate({ message: "UNIQUE constraint failed: x.id" })).toBe(true);
    expect(isDuplicate({ message: "nope" })).toBe(false);
    expect(isDuplicate(undefined)).toBe(false);
  });

  it("tells a removed election from a refused or a changed one", () => {
    const words = { action: "update the election", thing: "election" };
    expect(failureLine(null, { ...words, found: false })).toBe("This election has been removed.");
    expect(failureLine(null, { ...words, found: true })).toBe("You don’t have permission to update the election.");
    expect(failureLine(null, { ...words, found: true, guarded: true })).toBe("This election was changed by someone else — check it first.");
    expect(failureLine(null, { ...words, found: null })).toBe("Couldn’t update the election — try again.");
    // The re-read failed, so what became of the row is not claimed.
    expect(failureLine({ status: 409 }, { ...words, found: null })).toBe("Couldn’t update the election — try again.");
  });
});
