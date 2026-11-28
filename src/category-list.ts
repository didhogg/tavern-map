/**
 * Grouped category list with checkboxes, colour swatches and counts. Taken from the layer
 * map's sidebar (LayerMapUI.renderCategories) so the real map's POI column and the layer
 * map share one implementation and one look (tml-cat-* classes).
 */
export type CategoryListGroup = {
  name: string
  categories: Array<{ id: string; name: string; color: string; count: number }>
}

export type CategoryListOptions = {
  groups: CategoryListGroup[]
  hidden: Set<string>
  /** Lower-case filter text: matches a category or its group name. */
  query: string
  onToggle: (id: string, shown: boolean) => void
  emptyText: string
  noMatchText: string
}

function textElement(tag: string, className: string, text: string): HTMLElement {
  const element = document.createElement(tag)
  element.className = className
  element.textContent = text
  return element
}

export function renderCategoryList(container: HTMLElement, options: CategoryListOptions): void {
  container.replaceChildren()
  if (!options.groups.length) {
    container.append(textElement('div', 'tml-empty-small', options.emptyText))
    return
  }
  const { query, hidden } = options
  let visibleGroups = 0
  for (const group of options.groups) {
    const categories = group.categories.filter((category) =>
      !query || category.name.toLowerCase().includes(query) || group.name.toLowerCase().includes(query))
    if (!categories.length) continue
    visibleGroups += 1
    const details = document.createElement('details')
    details.className = 'tml-cat-group'
    details.open = options.groups.length <= 2 || visibleGroups <= 2
    const summary = document.createElement('summary')
    const label = document.createElement('span')
    label.textContent = group.name
    const count = document.createElement('span')
    count.className = 'tml-cat-group-count'
    count.textContent = `${categories.filter((category) => !hidden.has(category.id)).length}/${categories.length}`
    summary.append(label, count)
    details.append(summary)
    for (const category of categories) {
      const row = document.createElement('label')
      row.className = 'tml-cat-row'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = !hidden.has(category.id)
      checkbox.addEventListener('change', () => options.onToggle(category.id, checkbox.checked))
      const swatch = document.createElement('span')
      swatch.className = 'tml-swatch'
      swatch.style.background = category.color
      const name = document.createElement('span')
      name.className = 'tml-cat-name'
      name.textContent = category.name
      const itemCount = document.createElement('span')
      itemCount.className = 'tml-cat-count'
      itemCount.textContent = String(category.count)
      row.append(checkbox, swatch, name, itemCount)
      details.append(row)
    }
    container.append(details)
  }
  if (!container.childElementCount) container.append(textElement('div', 'tml-empty-small', options.noMatchText))
}
