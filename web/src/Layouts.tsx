type Box = [x: number, y: number, width: number, height: number]

/** The ready-made layouts, in the order of keys 1 to 7. Their real sizes are in style.css, under "Layouts". */
export const LAYOUTS = {
  side: { name: 'Side by side', page: [0, 0, 29, 29], picture: [31, 0, 33, 29], words: [0, 31, 64, 9] },
  bigPicture: { name: 'Big picture', page: [0, 0, 17, 29], picture: [19, 0, 45, 29], words: [0, 31, 64, 9] },
  bigPage: { name: 'Big page', page: [0, 0, 43, 29], picture: [45, 0, 19, 29], words: [0, 31, 64, 9] },
  tallPage: { name: 'Tall page', page: [0, 0, 31, 40], picture: [33, 0, 31, 23], words: [33, 25, 31, 15] },
  columns: { name: 'Full text', page: [0, 0, 23, 40], picture: [25, 0, 23, 40], words: [50, 0, 14, 40] },
  picture: { name: 'Only picture', picture: [0, 0, 64, 29], words: [0, 31, 64, 9] },
  page: { name: 'Only page', page: [0, 0, 64, 29], words: [0, 31, 64, 9] },
} satisfies Record<string, { name: string; page?: Box; picture?: Box; words: Box }>

export type Layout = keyof typeof LAYOUTS
export const layoutNames = Object.keys(LAYOUTS) as Layout[]

export function LayoutMenu({ value, onPick, note }: { value: Layout; onPick: (l: Layout) => void; note?: string }) {
  return (
    <div id="layouts" popover="auto" className="popup layouts">
      <p className="legend"><i className="page-box" />Page <i className="picture-box" />Picture <i className="words-box" />Words and buttons</p>
      {layoutNames.map((id, n) => {
        const { name, ...boxes } = LAYOUTS[id]
        return (
          <button key={id} aria-pressed={id === value} title={`Key ${n + 1}`} onClick={() => onPick(id)}>
            <svg viewBox="0 0 64 40" aria-hidden="true">
              {Object.entries(boxes).map(([part, [x, y, width, height]]) => <rect key={part} className={`${part}-box`} {...{ x, y, width, height }} rx="2" />)}
            </svg>
            {name}
          </button>
        )
      })}
      {note && <p className="legend">{note}</p>}
    </div>
  )
}
