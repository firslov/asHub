// Local, page-scoped selection. Only opaque keys advertised on the current
// view are eligible; the plugin still owns preview, validation and commit.
export function selectionToolbar(view, selected, { node, local, focusKeys, cancel, submit }) {
    const eligible = view.rows.filter(row => row.selectionKey !== undefined);
    const toolbar = node('div', 'resource-selection-toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', local('选择记录', 'Select records'));
    const allLabel = node('label', 'resource-selection-all');
    const all = node('input'); all.type = 'checkbox';
    allLabel.append(all, node('span', '', local('全选本页', 'Select this page')));
    const count = node('span', 'resource-selection-count');
    count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
    const remove = node('button', 'p-btn-danger resource-selection-delete', local('删除', 'Delete'));
    const exit = node('button', 'p-btn resource-selection-cancel', local('取消', 'Cancel'));
    exit.type = remove.type = 'button';
    focusKeys.set(all, 'selection:all'); focusKeys.set(remove, 'selection:delete');
    focusKeys.set(exit, 'selection:cancel');
    const inputs = new Map();
    const sync = () => {
        for (const [key, input] of inputs) input.checked = selected.has(key);
        all.checked = selected.size > 0 && selected.size === eligible.length;
        all.indeterminate = selected.size > 0 && !all.checked;
        remove.disabled = !selected.size;
        remove.dataset.unavailable = String(remove.disabled);
        count.textContent = local(`已选 ${selected.size} 项`, `${selected.size} selected`);
    };
    all.addEventListener('change', () => {
        selected.clear();
        if (all.checked) for (const row of eligible) selected.add(row.selectionKey);
        sync();
    });
    exit.addEventListener('click', cancel);
    remove.addEventListener('click', () => {
        if (selected.size) submit({ action: view.selection.action, values: { ...view.selection.values, keys: [...selected] } }, remove);
    });
    const commands = node('div', 'resource-selection-commands'); commands.append(exit, remove);
    toolbar.append(allLabel, count, commands); sync();
    return { toolbar, row(record, heading) {
        const key = record.selectionKey;
        if (key === undefined) {
            heading.append(node('small', 'resource-selection-locked', local('不可删除', 'Not removable')));
            return;
        }
        const label = node('label', 'resource-selection-item');
        const input = node('input'); input.type = 'checkbox'; input.checked = selected.has(key);
        focusKeys.set(input, 'selection:item:' + key); inputs.set(key, input);
        input.addEventListener('change', () => { if (input.checked) selected.add(key); else selected.delete(key); sync(); });
        label.append(input, node('span', '', record.title)); heading.replaceChildren(label);
    } };
}
