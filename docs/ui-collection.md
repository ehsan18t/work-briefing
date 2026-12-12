# Collection · search, selection and inspection

Open **Patterns** and try Sessions, then Rooms. Both use the same
[Collection](../web/src/design-system/composites/collection/Collection.tsx) with a small local
array. It does not fetch, submit or mutate caller data.

```tsx
<Collection
  rows={rows}
  label="Rooms"
  categoryLabel="Floor"
  quantityLabel="Seats"
  onOpen={showRoom}
/>
```

Provide stable, unique string IDs, nonempty titles and categories, and finite numeric quantities:
`{ id: "r-1", title: "Maple", category: "First", quantity: 20 }`. The empty category means all.
Opening a name passes its ID, not its position. The caller owns the detail panel, loading,
initial empty/error handling, retry and additions. Key the collection by dataset or reset
generation when replacing its identity, not on each edit. Additions retain the current view.

- Search matches names by trimmed case-insensitive substring. The category picker narrows
  results further. Name A–Z is the default order. Choose low/high quantity to sort numerically
  with name as the tie-breaker. Each change returns to page one. Clear filters resets search
  and category, retains sort and selection, and focuses Search. It appears when either filter is set.
  A zero-match message offers recovery.
- Above the compact layout, filters are inline. Below 38rem of available width, open **Filter
  and sort** to use a bottom sheet. Choices apply immediately; the results button, Escape or
  close dismisses the sheet without reverting them. Focus moves to the always-mounted search
  field even after a width change. The active category and sort stay visible outside the sheet.
- There is one table. On narrow screens each row stacks like a list with visible context labels.
  Column headers remain in the markup. Resize without replacing the row button, selection or page.
  Tab to a checkbox and use Space or tap it; the separate name button opens details with
  Enter, Space or a tap. **Select page** acts on the five visible rows at most; its mixed state
  selects the rest. The total includes selections hidden by filters or on other pages.
  **Clear selection** removes all of them.
- Previous/Next move one page. Navigation only appears for multiple pages. Boundary controls
  retain focus but announce unavailable and cannot activate. Verify screen-reader table navigation
  in the stacked layout, long labels, sheet focus return and keyboard paging in both themes.
