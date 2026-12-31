---
name: photo-check
description: Use when judging the photo candidates of a Dendro content run through the photo intake, from the reject pass to the owner's review sheet and `cli intake check`.
---

# Photo check

The photo intake turns the candidates of a run into picks, and the owner checks the picks.
Three **passes** of agents answer a fixed checklist: the reject pass (Haiku), the judge pass
(Sonnet), and the rank pass (Sonnet). The code computes keep and the difficulty step from the
answers with rule `P`, ranks the photos across the sources, and fills the quota of each cell.
A cell is one species and one part: leaf, bark, or fruit.

- A **pick** fills a slot of the quota at its difficulty step.
- A **reserve** is a next-best photo. It fills the slot when the owner drops a pick.
- A **short** cell has a slot with no photo.

The method is a record: `pipeline/intake/frozen.json`. The checks of the judge, with the rules
for scale, identity, hybrids, and variant leaf forms, are in `pipeline/intake/judge-V1.md`.

This skill is for a run whose `run.json` has `intake`. A run without it keeps
`photos stage` and `photos apply`. Below, `<out>` is the session scratchpad.

## Running a pass

Steps 1 to 3 each run one pass, `<pass>`, in this order:

1. Write the script:

   ```bash
   node pipeline/cli.ts intake jobs <name> --pass <pass> --out <out>
   ```

   When it says that the pass has no job to run, the pass is done.
2. Tell the owner the agent count and the USD range that it printed, and that messages wait
   until the collect ends. The owner's yes for these workflows is standing: go on.
3. Launch the printed script with the Workflow tool. Wait for the workflow to end, and run no
   other command in that time.
4. Collect at once, in the same session. The record of the workflow goes away with it.

   ```bash
   node pipeline/cli.ts intake collect <name> --pass <pass> --run <run id>
   ```

5. When the collect lists a job to run again, run `intake jobs` with `--retry` added, and do
   2 to 4 again.

A pass is **done** when `intake collect` prints `no job to run again`. When `intake jobs` exits
1, stop and send the owner what it printed. When a job had its last attempt, the owner can name a
photo of it to reject by hand (**The rows**). The other photos then go in a new job.

## The steps

- [ ] **Step 1: The reject pass.** Run the pass `reject`. When the run has Kew POWO rows, add
  `--powo <dir>`, the folder of the saved files of the `powo-harvest` skill. When the command
  names a missing file, send the owner the species and the file. Do not load the Kew page again.
  Done when the pass is done.

- [ ] **Step 2: The judge pass.** Run the pass `judge`. Done when the pass is done.

- [ ] **Step 3: The rank pass.** Run the pass `rank`. Done when the pass is done.

- [ ] **Step 4: Pick.**

  ```bash
  node pipeline/cli.ts intake agreement
  node pipeline/cli.ts intake pick <name> --out <out>
  ```

  The ladder sets how many picks the owner sees. Give `--check` only when the owner asks for
  more. Then check the row of each pick and reserve, as **The rows** says. When you change a
  verdict there, run `intake pick` again. Done when every pick and reserve passed the row
  checks.

- [ ] **Step 5: The sheet.** Publish each `sheet` folder that `intake pick` printed as a new
  private artifact, with its `photos/` files. Every `intake pick` gets a new artifact, because
  the answers of an old sheet do not fit a new one. Declare the `db` capability with this rule,
  so that only Editors and up can read or write the answers:

  ```json
  { "db": { "rules": [{ "path": "checks", "read": "admin", "write": "admin" }] } }
  ```

  Send the owner the link, the rung and its reason, the short cells, and the USD so far. When
  `intake agreement` printed `observe` lines, send them too. Done when the owner says that the
  check is done.

- [ ] **Step 6: Check.** Export the `checks` collection of each page to the scratchpad, as one
  JSON file or one `<code>.json` for each document. When `intake pick` made no sheet, the export
  is a file that holds `[]`: the check then records the rows of the code. Run, with one `--from` for each page:

  ```bash
  node pipeline/cli.ts intake check <name> --from <export>
  ```

  A bad file writes nothing: the command names each photo code. Ask the owner about a pick with
  no answer. When the stop rule fires, stop and send the owner what it printed: the
  escalated photos, and the numbers. Done when it exits 0.

- [ ] **Step 7: Widen.** When `intake check` prints widened species, run
  `intake pick <name> --widen --out <out>`. Check the row of each new pick and reserve (**The
  rows**). When you change a verdict there, run the same command again, with `--widen`. Then do
  steps 5 and 6 on that sheet. Done when
  `intake check` prints `no species widened`, or the owner says to leave those cells short.

Too few photos is better than bad photos. A short cell stays short, and the next fetch fills
it: `photos fetch` or `photos add`, then these steps again. A photo that has an answer is not
judged again.

## The rows

The judges see the photo and the source name only. Check the rest of each pick and reserve
from its row in `candidates.jsonl`. `intake/picks.json` names them by candidate id. For a change, record a verdict by hand:

```bash
node pipeline/cli.ts photos verdict <name> --candidate <id> --verdict <reject|escalate> [--case <case>] --note "<text>"
```

**Identity.** `intake pick` lists the picks and reserves whose species the CLI did not confirm
(`identity_match` is `null` or `false`). Open the source page at `origin` of each one, except a
Kew POWO row (below), and read the species that it names. A variety or a subspecies of the target's own species matches. When the page names
another species, or names none, escalate with `--case mismatch`. Eligible pages are iNaturalist
at research grade, USDA PLANTS, the US Forest Service, NRCS, a species-level category of
Wikimedia Commons, Bioimages, Trees and Shrubs Online, wildflower.org, Virginia Tech Dendrology,
and a university collection that names the species. When a page or a
caption plainly names another species than the row, escalate it too.

**Duplicates.** Look at the photos of each cell. When two of one target show the same image
(one photo on two sources, or a crop or a resize), keep the row of the source that comes first
in the fetch order: Bioimages, wildflower.org, Trees and Shrubs Online, Wikimedia Commons,
iNaturalist, USDA PLANTS. Reject the other, and name the kept candidate id in the note (owner
ruling 2026-09-26).

**Licence.** The licence on the row is on the allowlist and matches the source page. The
allowlist, and the two hosts with a written permission, are in `pipeline/lib/licenses.ts`. When
the licence is missing, ambiguous, or not redistributable, escalate with `--case license`.

**Kew POWO.** The saved gallery takes the place of the source page. Never open the `origin` of a
POWO row, with any tool. Find the hash after `#image=` of the `origin` in the gallery, and read
the caption of that image. The name at its start is the species. The text after `ID:<n>` is the
licence: the row's `license` shows the same holder and the same Creative Commons label.

**Another species.** The species comes from the source page, never from the photo. A photo whose
source names another species of the content set is escalated by the judge. Add it again under
that species with `photos add`. The first row stays as it is.

**The look-for line.** Compare the photos of a cell with the line of its species and part in
`pipeline/runs/<name>/look_for.json`. When a clear photo contradicts the line, trust the source,
and tell the owner which trait differs, so that they can correct the line.

An escalation has one of three cases: `mismatch` (the source page names another species, or
none), `license`, and `quality` (a sepia, toned, or heavily filtered image). The judge sets
`mismatch` and `quality`. The owner decides each one in `decisions.json`.

## Who writes what

- The CLI writes every file of the run. The agents of a pass only read.
- The owner writes `decisions.json`, `look_for.json` corrections, and
  `pipeline/intake/ladder.json`.
- The next step, `build`, is in the `content-run` skill.
