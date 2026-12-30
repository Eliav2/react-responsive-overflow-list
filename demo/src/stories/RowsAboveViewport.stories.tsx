import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { OverflowList } from "react-responsive-overflow-list";

const TAGS = ["React", "CSS", "HTML", "Node.js", "Redis", "TypeScript", "JavaScript", "PostgreSQL", "MongoDB", "GraphQL"];

/**
 * Repro for a list that is measured while its first row is above the top edge of the viewport.
 *
 * Rows were kept in an object keyed by their viewport-relative `top` and read back with `Object.keys`, which lists
 * negative keys after all the others. The first row, scrolled above the edge, was therefore read as the last one.
 *
 * Scroll until the first row is cut by the top edge, then press "Measure again". The number of visible tags has to
 * stay what it is with the whole list in view.
 */
const RowsAboveViewportRepro = ({ maxRows = 2, width = 260 }: { maxRows?: number; width?: number }) => {
  // Bumping this key remounts the list, which forces a fresh measuring pass at the current scroll position.
  const [renderKey, setRenderKey] = useState(0);

  return (
    <div style={{ minHeight: "300vh" }}>
      <button
        onClick={() => setRenderKey((key) => key + 1)}
        style={{ position: "fixed", top: 8, right: 8, padding: "4px 10px", border: "1px solid" }}
      >
        Measure again (count: {renderKey})
      </button>
      <OverflowList
        key={renderKey}
        data-testid="list"
        items={TAGS}
        maxRows={maxRows}
        renderItem={(tag) => <span style={{ padding: "4px 8px", background: "#fec" }}>{tag}</span>}
        renderOverflow={(hidden) => <span style={{ padding: "4px 8px", background: "#fcc" }}>+{hidden.length}</span>}
        style={{ gap: 8, width, border: "1px dashed blue" }}
      />
    </div>
  );
};

const meta = {
  title: "Behaviour/RowsAboveViewport",
  component: RowsAboveViewportRepro,
} satisfies Meta<typeof RowsAboveViewportRepro>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Two rows: the overflow indicator is compared against the last row. */
export const TwoRows: Story = {
  args: { maxRows: 2 },
};

/** One row: the visible count is taken from the first row. */
export const OneRow: Story = {
  args: { maxRows: 1 },
};
