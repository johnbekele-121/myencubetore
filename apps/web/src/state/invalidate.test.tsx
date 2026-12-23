import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { onAnswersSaved, onReportWritten, onRunStarted, onRunTerminal, onStageChanged } from "./invalidate";
import { useQuery } from "./useQuery";

const ID = "idea-x";
const ALL = ["ideas", `idea:${ID}`, `runs:${ID}`, `questions:${ID}`, `report:${ID}:latest`, `report:${ID}:versions`, `stages:${ID}:state`, `stages:${ID}:prototype`, `stages:${ID}:plan`, "idea:other", `report:other:latest`, `stages:other:state`];

/** Mount every key, let the first fetch settle, then report which keys refetched after `fire`. */
async function refetched(fire: () => void): Promise<string[]> {
  const counts: Record<string, number> = {};
  const hooks = ALL.map((k) =>
    renderHook(() =>
      useQuery(k, async () => {
        counts[k] = (counts[k] ?? 0) + 1;
        return counts[k];
      }),
    ),
  );
  await waitFor(() => hooks.forEach((h) => expect(h.result.current.data).toBe(1)));
  act(fire);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return ALL.filter((k) => counts[k] === 2);
}

describe("invalidate helpers", () => {
  it("onRunTerminal re-reads the whole idea domain and nothing of another idea", async () => {
    const got = await refetched(() => onRunTerminal(ID));
    expect(got).toEqual(ALL.filter((k) => !k.includes("other")));
  });

  it("onReportWritten covers report, idea, ideas and stage state, not runs or questions", async () => {
    expect(await refetched(() => onReportWritten(ID))).toEqual(["ideas", `idea:${ID}`, `report:${ID}:latest`, `report:${ID}:versions`, `stages:${ID}:state`, `stages:${ID}:prototype`, `stages:${ID}:plan`]);
  });

  it("onStageChanged covers stages, idea and ideas (an approve must refresh the stage bar)", async () => {
    expect(await refetched(() => onStageChanged(ID))).toEqual(["ideas", `idea:${ID}`, `stages:${ID}:state`, `stages:${ID}:prototype`, `stages:${ID}:plan`]);
  });

  it("onRunStarted covers ideas and runs", async () => {
    expect(await refetched(() => onRunStarted(ID))).toEqual(["ideas", `runs:${ID}`]);
  });

  it("onAnswersSaved always re-reads questions, and the report only when it changed", async () => {
    expect(await refetched(() => onAnswersSaved(ID, false))).toEqual([`questions:${ID}`]);
    vi.clearAllMocks();
  });

  it("onAnswersSaved with a new report version also writes the report domain", async () => {
    const got = await refetched(() => onAnswersSaved(ID, true));
    expect(got).toContain(`questions:${ID}`);
    expect(got).toContain(`report:${ID}:latest`);
    expect(got).toContain(`stages:${ID}:state`);
  });
});
