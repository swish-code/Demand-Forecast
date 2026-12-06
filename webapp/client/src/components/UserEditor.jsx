import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import { IconClose, IconCheck, IconSearch } from './Icons.jsx'
import { InfoBanner, Pill } from './ui.jsx'

/**
 * Create or edit one account.
 *
 * Kept as its own component because it is the only place in the app that
 * *writes* anything, and because scope assignment has real teeth: what an admin
 * ticks here is what the server will let that person query. Locations are read
 * live from the model rather than a stored list, so a new store shows up here
 * the moment it appears in Power BI.
 */

const ROLE_HELP = {
  admin: 'Sees every brand and location, and can manage users.',
  stakeholder: 'Read-only across the brands you grant. Intended for head office.',
  store: 'Read-only, normally locked to one brand and its own locations.',
  viewer:
    'View only. Sees the brands and stores you grant, and is never added to the daily emails — for someone in a department who just needs to look.',
}

const STATUS_HELP = {
  active: 'Can sign in now, whether or not they have ever opened the app.',
  pending: 'Cannot sign in until you make them active.',
  suspended: 'Blocked, and any open session ends immediately.',
  disabled: 'Blocked. Use for people who have left.',
}

/**
 * The rail's own names for the pages, so a grant reads the way the app does.
 *
 * The ids are what the server stores and enforces; nobody granting access
 * should have to know that "component" is the page called Stock Article.
 */
const PAGE_LABELS = {
  summary: 'Overview',
  product: 'Products',
  component: 'Stock Article',
  /*
   * The combined production page, and the four carved out of it.
   *
   * `madeinhouse` held every production source in one table; `src-ck`,
   * `src-bakery`, `src-factory` and `src-none` split it by where an article is
   * actually made. All five were missing from this map, so the picker fell back
   * to the raw id and offered "Madeinhouse" and "Src-Ck" - which an
   * administrator has no way to recognise as a page, let alone tell apart.
   *
   * `madeinhouse` and `src-ck` are BOTH labelled Production in the rail, so the
   * combined one is qualified here. Without that the picker would show two
   * identical options governing different access. It is also switched off at
   * the moment - see PRODUCTION_PAGE_ON in App.jsx - and a grant for it is
   * still honoured, so it stays offered rather than hidden.
   */
  madeinhouse: 'Production (all sites)',
  'src-ck': 'Production',
  'src-bakery': 'Swish Bakery',
  'src-factory': 'YELO Factory',
  'src-none': 'Unclassified',
  // The Costing Department's page, 19 Nov 2026 - its id is `costing`.
  costing: 'Monthly MC Analysis',
  // Store Supply & Forecast, 3 Dec 2026 - its id is `stores`.
  stores: 'Store Supply & Forecast',
  warehouse: 'Warehouse Insights',
  'wh-analysis': 'Forecast Insights',
  production: "Tomorrow's Prep",
  'prod-plan': 'Prepare Production Plan',
  guide: 'Guide',
  'sales-plan': 'Sales plan',
  admin: 'Admin',
}

export function UserEditor({ mode, user, roles, statuses, departments = [], departmentPages = {}, pageIds = [], pageOnlyDepartments = [], brands, currentUserId, onClose, onSaved }) {
  const creating = mode === 'create'

  const [email, setEmail] = useState(user?.email ?? '')
  const [name, setName] = useState(user?.name ?? '')
  const [role, setRole] = useState(user?.role ?? 'store')
  /*
   * A pending account opens on Active, because that is why it is being opened.
   *
   * The status buttons carried whatever the row already held, so editing a
   * pending account to give it brands and branches saved it as pending again.
   * The administrator had done the granting they were asked to do and the
   * person was still refused at the door, told to request access they had just
   * been given — with no sign anywhere that the two were the same thing.
   *
   * Everything else keeps its own status: suspending somebody and then editing
   * their brands must not quietly let them back in.
   */
  const [status, setStatus] = useState(
    user?.status === 'pending' ? 'active' : (user?.status ?? 'active')
  )
  const [department, setDepartment] = useState(user?.department ?? '')

  /*
   * Which pages this one account may open, or none for "let the department
   * decide".
   *
   * An explicit grant is what the department rule cannot express: somebody in
   * Production who also needs the Overview, without every Production account
   * getting it. Empty means unset rather than "no pages" — locking an account
   * out of everything is not something a blank form should be able to do by
   * accident.
   */
  const [pages, setPages] = useState(() => new Set(user?.pages ?? []))
  const [brandCodes, setBrandCodes] = useState(
    () => new Set((user?.scopes ?? []).map((s) => s.brand).filter(Boolean))
  )
  const [locations, setLocations] = useState(
    () => new Set((user?.scopes ?? []).map((s) => s.location).filter(Boolean))
  )

  const [available, setAvailable] = useState([])
  const [loadingLocations, setLoadingLocations] = useState(false)
  const [locationQuery, setLocationQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [issued, setIssued] = useState(null)
  const dialog = useRef(null)

  // Admins are all-access by definition, so a scope picker would be a lie.
  const scoped = role !== 'admin'

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && !busy && onClose()
    window.addEventListener('keydown', onKey)
    dialog.current?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, busy])

  /*
   * Choosing Management grants every brand.
   *
   * Somebody in Management is never being restricted to one chain, and having
   * to tick nine brands afterwards was a step that only ever ended one way.
   * Every other department leaves the grants alone — Branches and Area Managers
   * are precisely the ones that should be narrow.
   *
   * Turning the department off again does not take the brands away: they may
   * have been chosen deliberately, and quietly revoking access is worse than
   * leaving a tick the admin can clear.
   */
  /** The production types this department is confined to, or null for all. */

  /*
   * The pages it is confined to, which is a separate restriction.
   *
   * Procurement and Supply Chain buy and move the stock, so they need every
   * production type — but they have no use for product-level sales figures.
   * "All three types, one page" cannot be read off the type list, because
   * having no type restriction used to mean having no page restriction either,
   * so the form said nothing at all when either was picked.
   */
  const departmentPagesFor = departmentPages?.[department] ?? null

  /*
   * Departments whose access is decided entirely by the department.
   *
   * Warehouse, Production, Bakery and YELO Factory each hold ONE page and see
   * all of it - see PAGE_ONLY_DEPARTMENTS on the server, which is where this
   * list comes from rather than being repeated here. For those four the page,
   * brand and branch pickers are not just unnecessary, they are misleading: a
   * brand tick would look like it narrowed the data and the server would
   * ignore it, because `loadScope` returns unrestricted for them.
   *
   * So the pickers are hidden and nothing is sent for them, which lets the
   * department default apply cleanly.
   */
  const pageOnly = Boolean(department) && pageOnlyDepartments.includes(department)

  /*
   * Choosing a department that works across the business grants every brand.
   *
   * Management already did this. Production, Bakery and Warehouse are the same
   * shape of job: somebody in the warehouse handles raw materials for every
   * chain, not for one of them, and leaving the form saying "this account will
   * see no data at all" after picking their department is a step that only ever
   * ended one way.
   *
   * Turning the department off again does not take the brands away: they may
   * have been chosen deliberately, and quietly revoking access is worse than
   * leaving a tick the admin can clear.
   */
  const pickDepartment = (d) => {
    const next = department === d ? '' : d
    setDepartment(next)
    if (next === 'Management' || departmentPages?.[next]) {
      setBrandCodes(new Set(brands.map((b) => b.code)))
    }
  }

  const allBrands = brands.length > 0 && brandCodes.size === brands.length
  const allLocations = available.length > 0 && locations.size === available.length

  // Locations for whichever brands are ticked, straight from the model.
  useEffect(() => {
    if (!scoped || brandCodes.size === 0) {
      setAvailable([])
      return
    }
    let cancelled = false
    setLoadingLocations(true)
    Promise.all(
      [...brandCodes].map((code) =>
        api
          .slicers({ brand: code })
          .then((r) => (r.locations ?? []).map((l) => ({ brand: code, location: String(l) })))
          .catch(() => [])
      )
    )
      .then((lists) => {
        if (cancelled) return
        const seen = new Set()
        const flat = []
        for (const row of lists.flat()) {
          if (seen.has(row.location)) continue
          seen.add(row.location)
          flat.push(row)
        }
        setAvailable(flat.sort((a, b) => a.location.localeCompare(b.location)))
      })
      .finally(() => !cancelled && setLoadingLocations(false))
    return () => {
      cancelled = true
    }
  }, [brandCodes, scoped])

  const visibleLocations = useMemo(() => {
    const q = locationQuery.trim().toLowerCase()
    if (!q) return available
    return available.filter((r) => r.location.toLowerCase().includes(q))
  }, [available, locationQuery])

  const toggle = (set, value, apply) => {
    const next = new Set(set)
    next.has(value) ? next.delete(value) : next.add(value)
    apply(next)
  }

  // Locations that belong to a brand no longer ticked would be dead rows.
  useEffect(() => {
    if (!available.length) return
    const valid = new Set(available.map((r) => r.location))
    setLocations((prev) => {
      const next = new Set([...prev].filter((l) => valid.has(l)))
      return next.size === prev.size ? prev : next
    })
  }, [available])

  const scopes = useMemo(() => {
    if (!scoped) return []
    const rows = [...brandCodes].map((brand) => ({ brand, location: null }))
    const byBrand = new Map(available.map((r) => [r.location, r.brand]))
    for (const location of locations) {
      rows.push({ brand: byBrand.get(location) ?? [...brandCodes][0] ?? null, location })
    }
    return rows
  }, [scoped, brandCodes, locations, available])

  async function save() {
    setBusy(true)
    setError(null)
    try {
      if (creating) {
        /*
         * Nothing is sent for a page-only department.
         *
         * Its pickers are hidden, so whatever `pages` and `scopes` happen to
         * hold is stale state from before the department was chosen. Sending it
         * would write a grant the server then ignores - and an explicit grant
         * WINS over the department default, so a leftover tick could quietly
         * confine the account to the wrong page.
         */
        const res = await api.admin.createUser({ email, name, role, status, department: department || null, pages: pageOnly ? null : pages.size ? [...pages] : null, scopes: pageOnly ? [] : scopes })
        // Shown once and never recoverable — the admin has to pass it on now.
        setIssued({ email: res.user.email, verb: 'created' })
      } else {
        await api.admin.updateUser(user.id, { name, role, status, department: department || null, pages: pageOnly ? null : pages.size ? [...pages] : null, scopes: pageOnly ? [] : scopes })
        onSaved(`Saved changes to ${user.email}.`)
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }


  async function remove() {
    if (!window.confirm(`Delete ${user.email}? Their sign-in history is removed too.`)) return
    setBusy(true)
    setError(null)
    try {
      await api.admin.deleteUser(user.id)
      onSaved(`Deleted ${user.email}.`)
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  const canSave = creating ? email.includes('@') : true
  // Deleting the account you are signed in as is refused by the server; not
  // offering the button is kinder than explaining the refusal.
  const isSelf = !creating && user?.id === currentUserId

  return (
    <div className="modal" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        className="modal__card"
        role="dialog"
        aria-modal="true"
        aria-label={creating ? 'Add user' : `Edit ${user?.email}`}
        tabIndex={-1}
        ref={dialog}
      >
        <div className="modal__head">
          <div>
            <h2 className="modal__title">{creating ? 'Add user' : name || user?.email}</h2>
            {!creating && <span className="modal__sub">{user?.email}</span>}
          </div>
          <button type="button" className="btn btn--icon" onClick={onClose} aria-label="Close">
            <IconClose size={14} />
          </button>
        </div>

        <div className="modal__body">
          {issued ? (
            <>
              {/* Nothing to hand over any more. The account is an entry in the
                  access list; the person signs in with the work account they
                  already have. */}
              <InfoBanner>
                <strong>{issued.email} can sign in now.</strong> They press{' '}
                <em>Sign in with Microsoft</em> on the sign-in page and use their work account —
                there is no password to send them.
              </InfoBanner>
            </>
          ) : (
            <>
              {error && <InfoBanner tone="warn">{error}</InfoBanner>}

              {/* Access is granted here, not requested from here.
                  Nobody has to sign in first and wait to be approved — the row
                  is the grant, and it sits waiting for them. */}
              {creating && (
                <InfoBanner>
                  <strong>They do not need to sign in first.</strong> Save this with the status set
                  to <em>active</em> and they can sign in with Microsoft whenever they like — no
                  request, no approval step. Use the address their work account signs in with.
                </InfoBanner>
              )}

              <div className="form2">
                <label className="field">
                  <span className="field__label">Email</span>
                  <input
                    className="field__input"
                    type="email"
                    value={email}
                    disabled={!creating}
                    autoComplete="off"
                    placeholder="name@swishhh.net"
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field__label">Name</span>
                  <input
                    className="field__input"
                    value={name}
                    placeholder="Optional"
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
              </div>

              <div className="form2">
                <div className="field">
                  <span className="field__label">Role</span>
                  <div className="choices">
                    {roles.map((r) => (
                      <button
                        key={r}
                        type="button"
                        className={`choice${role === r ? ' choice--on' : ''}`}
                        onClick={() => setRole(r)}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                  <span className="field__help">{ROLE_HELP[role]}</span>
                </div>

                <div className="field">
                  <span className="field__label">Status</span>
                  <div className="choices">
                    {statuses.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`choice${status === s ? ' choice--on' : ''}`}
                        onClick={() => setStatus(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  <span className="field__help">{STATUS_HELP[status]}</span>
                  {status !== 'active' && (
                    <InfoBanner tone="warn">
                      <strong>This account cannot sign in while it is {status}.</strong> Brands and
                      branches below decide what they see once they are in — they do not let them
                      in. Choose <em>Active</em> for that.
                    </InfoBanner>
                  )}
                </div>
              </div>

              {departments.length > 0 && (
                <div className="field">
                  <span className="field__label">Department</span>
                  <div className="choices choices--wrap">
                    {departments.map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`choice${department === d ? ' choice--on' : ''}`}
                        onClick={() => pickDepartment(d)}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                  <span className="field__help">
                    Which part of the business they sit in. Separate from role — role decides what
                    they may see; this is who they are, and the usage figures group on it.
                  </span>
                  {departmentPagesFor ? (
                    <InfoBanner>
                      <strong>
                        {department} opens {departmentPagesFor.length === 1 ? 'one page' : `${departmentPagesFor.length} pages`}:{' '}
                        {departmentPagesFor.map((p) => PAGE_LABELS[p] ?? p).join(', ')}.
                      </strong>{' '}
                      Every other page is refused by the server, not merely hidden, so a typed
                      address cannot reach one. There is no production-type restriction any more —
                      raw materials, prep steps and the items the kitchens produce are all shown,
                      because these accounts order from the whole list. Every brand has been ticked
                      below; untick any they should not see.
                    </InfoBanner>
                  ) : null}
                </div>
              )}

              {pageIds.length > 0 && role !== 'admin' && !pageOnly && (
                <div className="field">
                  <span className="field__label">Pages</span>
                  <div className="choices choices--wrap">
                    {pageIds.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className={`choice${pages.has(p) ? ' choice--on' : ''}`}
                        onClick={() =>
                          setPages((prev) => {
                            const next = new Set(prev)
                            next.has(p) ? next.delete(p) : next.add(p)
                            return next
                          })
                        }
                      >
                        {PAGE_LABELS[p] ?? p}
                      </button>
                    ))}
                  </div>
                  <span className="field__help">
                    {pages.size
                      ? 'This account opens only the pages ticked here, whatever its department would allow. The server refuses the rest, so a typed address cannot get past it.'
                      : 'Nothing ticked, so the department decides — which for most departments is every page. Tick pages to restrict this account to them, or to give it one its department does not normally see.'}
                  </span>
                  {pages.size > 0 && !pages.has('component') && department && departmentPagesFor && (
                    <InfoBanner tone="warn">
                      This grant does not include Ingredients, which is the page {department}{' '}
                      normally works from.
                    </InfoBanner>
                  )}
                </div>
              )}

              {/*
                * Brands and Locations together, behind one guard.
                *
                * A fragment because the two are siblings: a JSX expression
                * holds one child, and `{cond && (<div/>{other})}` does not
                * parse - which is exactly how the first attempt failed.
                */}
              {!pageOnly && (
                <>
              <div className="field">
                <span className="field__label">
                  Brands
                  {scoped && brands.length > 0 && (
                    <button
                      type="button"
                      className="pop__link"
                      onClick={() => setBrandCodes(allBrands ? new Set() : new Set(brands.map((b) => b.code)))}
                    >
                      {allBrands ? 'Clear all' : 'Select all'}
                    </button>
                  )}
                </span>
                {scoped ? (
                  <>
                    <div className="choices choices--wrap">
                      {brands.map((b) => (
                        <button
                          key={b.code}
                          type="button"
                          className={`choice${brandCodes.has(b.code) ? ' choice--on' : ''}`}
                          onClick={() => toggle(brandCodes, b.code, setBrandCodes)}
                        >
                          {brandCodes.has(b.code) && <IconCheck size={11} />}
                          {b.label}
                        </button>
                      ))}
                    </div>
                    <span className="field__help">
                      {brandCodes.size === 0
                        ? 'Nothing selected — this account will see no data at all.'
                        : `Sees ${brandCodes.size} of ${brands.length} brands.`}
                    </span>
                  </>
                ) : (
                  <span className="field__help">Admins see every brand. Nothing to choose.</span>
                )}
              </div>

              {scoped && brandCodes.size > 0 && (
                <div className="field">
                  <span className="field__label">
                    Locations
                    {available.length > 0 && (
                      <button
                        type="button"
                        className="pop__link"
                        onClick={() =>
                          setLocations(allLocations ? new Set() : new Set(available.map((r) => r.location)))
                        }
                      >
                        {allLocations ? 'Clear all' : 'Select all'}
                      </button>
                    )}
                  </span>

                  {available.length > 12 && (
                    <div className="pop__search">
                      <IconSearch size={13} />
                      <input
                        value={locationQuery}
                        placeholder="Find a location…"
                        onChange={(e) => setLocationQuery(e.target.value)}
                      />
                    </div>
                  )}

                  <div className="checks">
                    {loadingLocations ? (
                      <span className="field__help">Reading locations from Power BI…</span>
                    ) : visibleLocations.length === 0 ? (
                      <span className="field__help">
                        {available.length === 0
                          ? 'Could not read locations for this brand right now.'
                          : 'No location matches that search.'}
                      </span>
                    ) : (
                      visibleLocations.map((row) => (
                        <button
                          key={row.location}
                          type="button"
                          className={`check${locations.has(row.location) ? ' check--on' : ''}`}
                          onClick={() => toggle(locations, row.location, setLocations)}
                        >
                          <span className="check__box">
                            {locations.has(row.location) && <IconCheck size={10} />}
                          </span>
                          <span className="check__label">{row.location}</span>
                          {brandCodes.size > 1 && <Pill tone="slate">{row.brand}</Pill>}
                        </button>
                      ))
                    )}
                  </div>

                  <span className="field__help">
                    {locations.size === 0
                      ? 'None ticked means every location in the brands above.'
                      : `Limited to ${locations.size} location${locations.size === 1 ? '' : 's'}.`}
                  </span>
                </div>
              )}
                </>
              )}
            </>
          )}
        </div>

        <div className="modal__foot">
          {issued ? (
            <button type="button" className="btn btn--primary" onClick={() => onSaved(null)}>
              Done
            </button>
          ) : (
            <>
              {!creating && (
                <div className="modal__foot-left">
                  {/* No "reset password": there is none to reset. Somebody who
                      cannot sign in is a question for the tenant, not for this
                      dialog. */}
                  {/*
                    * Shown even when it cannot be used.
                    *
                    * Deleting your own account is refused by the server, so the
                    * button used to be hidden on your own row — and an absent
                    * button is indistinguishable from a missing feature. An
                    * administrator opening their own account saw no way to
                    * delete anybody and reasonably concluded there wasn't one.
                    * Disabled with a reason says which of the two it is.
                    */}
                  <button
                    type="button"
                    className="btn btn--danger"
                    disabled={busy || isSelf}
                    onClick={remove}
                    title={
                      isSelf
                        ? 'You cannot delete the account you are signed in with. Ask another administrator.'
                        : 'Remove this account and its sign-in history'
                    }
                  >
                    Delete
                  </button>
                  {isSelf && (
                    <span className="field__help">This is the account you are signed in with.</span>
                  )}
                </div>
              )}
              <button type="button" className="btn" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn--primary" disabled={busy || !canSave} onClick={save}>
                {busy ? 'Saving…' : creating ? 'Create account' : 'Save changes'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
