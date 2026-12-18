/**
 * The folders a selection of folders stands for: each one and every folder inside it, at any depth. `roots` selects
 * the starting ids (SELECT ?, a json_each, an outer column). A folder holds what its subfolders hold, so looking in a
 * folder (its page, search, Ask, the AI apps) looks in all of them.
 */
export const SUBTREE = (roots: string) => `(WITH RECURSIVE sub(id) AS (${roots} UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) SELECT id FROM sub)`
