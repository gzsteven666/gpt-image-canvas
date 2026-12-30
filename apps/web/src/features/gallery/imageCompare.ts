export const maxZoom = 4;
export const initialView = { split: 50, swapped: false, zoom: 1, panning: false, x: 50, y: 50 };

type View = typeof initialView;
type Action =
  | { type: "split"; value: number }
  | { type: "swap" }
  | { type: "zoom"; delta: 1 | -1 }
  | { type: "togglePan" }
  | { type: "pan"; dx: number; dy: number }
  | { type: "reset" };

function percent(value: number) {
  return Math.max(0, Math.min(100, value));
}

export function changeView(view: View, action: Action): View {
  switch (action.type) {
    case "split":
      return { ...view, split: percent(action.value) };
    case "swap":
      return { ...view, swapped: !view.swapped };
    case "zoom": {
      const zoom = Math.max(1, Math.min(maxZoom, view.zoom + action.delta * 0.5));
      return zoom === 1 ? { ...view, zoom, panning: false, x: 50, y: 50 } : { ...view, zoom };
    }
    case "togglePan":
      return { ...view, panning: view.zoom > 1 && !view.panning };
    case "pan":
      if (!view.panning) return view;
      // Drag deltas are percentages of the viewport. Transform origin spans only the overflow.
      return {
        ...view,
        x: percent(view.x - action.dx / (view.zoom - 1)),
        y: percent(view.y - action.dy / (view.zoom - 1))
      };
    case "reset":
      return initialView;
  }
}
