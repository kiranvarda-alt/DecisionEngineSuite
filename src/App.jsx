import { lazy, Suspense, useEffect, useRef, useState } from "react";
import RuleImporter from "./RuleImporter.jsx";

const ApplicationWorkspace = lazy(() => import("./ApplicationWorkspace.jsx"));

const startingGroups = [
  { name: "Engineering", owner: "Jordan Lee", description: "Product engineering & platform", members: 8, applications: 4, updated: "Today, 11:06 AM", color: "green" },
  { name: "Design team", owner: "Morgan Chen", description: "Product & brand design", members: 5, applications: 3, updated: "Yesterday", color: "orange" },
  { name: "All team", owner: "Jordan Lee", description: "Everyone in Northstar Studio", members: 24, applications: 5, updated: "Nov 4, 2026", color: "blue" },
  { name: "Marketing", owner: "Sam Rivera", description: "Growth, content & communications", members: 6, applications: 3, updated: "Nov 1, 2026", color: "yellow" },
];

function Icon({ name, size = 17 }) {
  const props = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true };
  const paths = {
    orbit: <path d="M4 13.2 9.2 5l2.7 5.2L20 7l-5.3 12-3-5.3L4 13.2Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />,
    applications: <><rect x="4" y="4" width="6.5" height="6.5" rx="1.4" stroke="currentColor" strokeWidth="1.7" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.4" stroke="currentColor" strokeWidth="1.7" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.4" stroke="currentColor" strokeWidth="1.7" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.4" stroke="currentColor" strokeWidth="1.7" /></>,
    groups: <path d="M16 20v-1.6a3.4 3.4 0 0 0-3.4-3.4H7.4A3.4 3.4 0 0 0 4 18.4V20m12-13.7a3.1 3.1 0 0 1 0 6M20 20v-1.6a3.4 3.4 0 0 0-2.6-3.3M10 12a3.6 3.6 0 1 0 0-7.2 3.6 3.6 0 0 0 0 7.2Z" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />,
    importer: <path d="M4 8h13m0 0-3-3m3 3-3 3M20 16H7m0 0 3-3m-3 3 3 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />,
    exporter: <path d="M12 15V3m0 0L8 7m4-4 4 4M5 13v6h14v-6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />,
    help: <><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6" /><path d="M9.6 9a2.5 2.5 0 1 1 4.1 1.9c-1.1.9-1.7 1.3-1.7 2.6m0 3h.01" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></>,
    chevron: <path d="m7 10 5 5 5-5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />,
    search: <><circle cx="10.8" cy="10.8" r="6.8" stroke="currentColor" strokeWidth="1.7" /><path d="m16 16 4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></>,
    filter: <path d="M4 7h16M7 12h10m-7 5h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />,
    sort: <path d="M8 5v14m0 0-4-4m4 4 4-4m4-6 4-4m-4 4-4-4m4 4v10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />,
    add: <path d="M12 5v14m-7-7h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />,
    edit: <><path d="M12 20h9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /><path d="m16.5 3.5 4 4L9 19l-5 1 1-5L16.5 3.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></>,
    delete: <><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></>,
    more: <><circle cx="5" cy="12" r="1.5" fill="currentColor" /><circle cx="12" cy="12" r="1.5" fill="currentColor" /><circle cx="19" cy="12" r="1.5" fill="currentColor" /></>,
    check: <path d="m5 12 4 4L19 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />,
    close: <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />,
    notification: <path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />,
  };
  return <svg {...props}>{paths[name]}</svg>;
}

function Sidebar({ view, setView, applicationCount, groupCount, workspaces, workspaceId, onSelectWorkspace, onAddWorkspace, onRenameWorkspace }) {
  const links = [
    { id: "applications", label: "Applications", count: applicationCount },
    { id: "groups", label: "Access Groups", count: groupCount },
    { id: "importer", label: "Importer" },
    { id: "exporter", label: "Exporter" },
  ];
  return (
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Icon name="orbit" size={19} /></span><span>Decision Engine Suite</span></div>
      <div className="workspace-label">Workspace</div>
      <div className="workspace-select-wrap"><span className="workspace-avatar">{workspaces.find((workspace) => workspace.id === workspaceId)?.name.slice(0, 1).toUpperCase() ?? "W"}</span><select className="workspace-select" value={workspaceId ?? ""} onChange={(event) => onSelectWorkspace(Number(event.target.value))} aria-label="Select workspace">{workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}</select><button className="workspace-edit" type="button" title="Rename workspace" aria-label="Rename workspace" disabled={!workspaceId} onClick={onRenameWorkspace}><Icon name="edit" size={14} /></button></div>
      <button className="workspace-add" type="button" onClick={onAddWorkspace}><Icon name="add" size={13} />Add workspace</button>
      <div className="nav-label">Manage</div>
      <nav aria-label="Workspace management">{links.map((link) => <button className={`nav-link${view === link.id ? " active" : ""}`} key={link.id} type="button" aria-current={view === link.id ? "page" : undefined} onClick={() => setView(link.id)}><Icon name={link.id} /><span>{link.label}</span>{link.count != null && <span className="nav-count">{String(link.count).padStart(2, "0")}</span>}</button>)}</nav>
      <div className="sidebar-bottom"><div className="help-link"><Icon name="help" size={16} />Help &amp; support</div><div className="profile"><span className="profile-avatar">JL</span><div className="profile-info"><div className="profile-name">Jordan Lee</div><div className="profile-email">jordan@northstar.studio</div></div><Icon name="more" size={15} /></div></div>
    </aside>
  );
}

export function ApplicationRow({ item, onRename, onDelete, onStatusChange, onOpen, deleting }) {
  return <tr><td><div className="app-cell"><span className={`app-icon ${item.color}`}>{item.icon}</span><div><div className="app-name"><button className="app-open" type="button" onClick={() => onOpen(item.id)}>{item.name}</button></div><div className="app-owner">{item.owner}</div></div></div></td><td>{item.category}</td><td><button className={`status ${item.status.toLowerCase()}`} type="button" aria-label={`Change ${item.name} status from ${item.status}`} onClick={() => onStatusChange(item)}>{item.status}</button></td><td>{item.members} people</td><td>{item.updated}</td><td><div className="row-actions"><button className="row-action" type="button" aria-label={`Rename ${item.name}`} title="Rename application" onClick={() => onRename(item)} disabled={deleting}><Icon name="edit" size={15} /></button><button className="row-action delete-action" type="button" aria-label={`Delete ${item.name}`} title="Delete application" onClick={() => onDelete(item)} disabled={deleting}><Icon name="delete" size={15} /></button></div></td></tr>;
}

function GroupRow({ item, onMore }) {
  return <tr><td><div className="app-cell"><span className={`app-icon ${item.color}`}><Icon name="groups" size={17} /></span><div><div className="app-name">{item.name}</div><div className="app-owner">{item.description}</div></div></div></td><td>{item.owner}</td><td>{item.members} people</td><td>{item.applications} apps</td><td>{item.updated}</td><td><button className="row-action" type="button" aria-label={`More actions for ${item.name}`} title="More actions" onClick={() => onMore(item.name)}><Icon name="more" size={16} /></button></td></tr>;
}

function CreateDialog({ dialogRef, view, onCreate }) {
  const isApplications = view === "applications";
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const created = await onCreate(Object.fromEntries(new FormData(form)));
    if (!created) return;
    form.reset();
    dialogRef.current?.close();
  }
  return <dialog ref={dialogRef} aria-labelledby="dialog-title"><form onSubmit={submit}><div className="dialog-head"><div><h2 id="dialog-title">{isApplications ? "Add application" : "Create access group"}</h2><p>{isApplications ? "Connect an application to this workspace." : "Create a group to organize workspace access."}</p></div><button className="icon-button" type="button" aria-label="Close dialog" onClick={() => dialogRef.current?.close()}><Icon name="close" /></button></div><div className="dialog-body">{isApplications ? <><label className="field">Application name<input name="name" required maxLength="60" placeholder="e.g. Airtable" /></label><label className="field">Category<select name="category"><option>Productivity</option><option>Design</option><option>Development</option><option>Communication</option><option>Other</option></select></label><label className="field">Status<select name="status"><option>Active</option><option>Pending</option></select></label></> : <><label className="field">Group name<input name="name" required maxLength="60" placeholder="e.g. Customer success" /></label><label className="field">Group description<input name="description" maxLength="100" placeholder="What does this group do?" /></label><label className="field">Group owner<input name="owner" required maxLength="60" placeholder="e.g. Jordan Lee" /></label></>}</div><div className="dialog-footer"><button className="button-secondary" type="button" onClick={() => dialogRef.current?.close()}>Cancel</button><button className="button-primary" type="submit">{isApplications ? "Add application" : "Create group"}</button></div></form></dialog>;
}

function WorkspaceDialog({ dialogRef, mode, workspace, onSave, onClose }) {
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = new FormData(form).get("name");
    if (await onSave(name)) {
      form.reset();
      dialogRef.current?.close();
    }
  }
  return <dialog key={mode} ref={dialogRef} onClose={onClose} aria-labelledby="workspace-dialog-title"><form onSubmit={submit}><div className="dialog-head"><div><h2 id="workspace-dialog-title">{mode === "create" ? "Add workspace" : "Rename workspace"}</h2><p>{mode === "create" ? "Create a workspace for its own applications and rules." : "Choose a new name for this workspace."}</p></div><button className="icon-button" type="button" aria-label="Close dialog" onClick={() => dialogRef.current?.close()}><Icon name="close" /></button></div><div className="dialog-body"><label className="field">Workspace name<input key={workspace?.id ?? "new"} name="name" defaultValue={mode === "rename" ? workspace?.name ?? "" : ""} required maxLength="100" autoFocus placeholder="e.g. Product team" /></label></div><div className="dialog-footer"><button className="button-secondary" type="button" onClick={() => dialogRef.current?.close()}>Cancel</button><button className="button-primary" type="submit">{mode === "create" ? "Create workspace" : "Save name"}</button></div></form></dialog>;
}

function RenameApplicationDialog({ dialogRef, application, onSave, onClose }) {
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = new FormData(form).get("name");
    if (await onSave(application, name)) dialogRef.current?.close();
  }
  return <dialog key={application?.id ?? "none"} ref={dialogRef} onClose={onClose} aria-labelledby="application-name-dialog-title"><form onSubmit={submit}><div className="dialog-head"><div><h2 id="application-name-dialog-title">Rename application</h2><p>Update the application name without changing its saved rules or adapters.</p></div><button className="icon-button" type="button" aria-label="Close dialog" onClick={() => dialogRef.current?.close()}><Icon name="close" /></button></div><div className="dialog-body"><label className="field">Application name<input key={application?.id ?? "none"} name="name" defaultValue={application?.name ?? ""} required maxLength="100" autoFocus /></label></div><div className="dialog-footer"><button className="button-secondary" type="button" onClick={() => dialogRef.current?.close()}>Cancel</button><button className="button-primary" type="submit">Save name</button></div></form></dialog>;
}

function DeleteApplicationDialog({ dialogRef, application, onConfirm, onClose, deleting }) {
  return <dialog ref={dialogRef} onClose={onClose} onCancel={(event) => deleting && event.preventDefault()} aria-labelledby="application-delete-title" aria-describedby="application-delete-description">
    <div className="dialog-head"><div><h2 id="application-delete-title">Confirm application deletion</h2><p>This action cannot be undone.</p></div></div>
    <p className="delete-confirmation" id="application-delete-description">Delete <strong>{application?.name ?? "this application"}</strong> and all its rules, version history, letters, and input data?</p>
    <div className="dialog-footer"><button className="button-secondary" type="button" onClick={() => dialogRef.current?.close()} disabled={deleting}>Cancel</button><button className="button-danger" type="button" onClick={onConfirm} disabled={!application || deleting}>{deleting ? "Deleting..." : "Delete application"}</button></div>
  </dialog>;
}

function ApplicationsDashboard() {
  const [applications, setApplications] = useState([]);
  const [groups, setGroups] = useState(startingGroups);
  const [workspaces, setWorkspaces] = useState([]);
  const [workspaceId, setWorkspaceId] = useState(null);
  const [workspaceMode, setWorkspaceMode] = useState("create");
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
  const [renamingApplication, setRenamingApplication] = useState(null);
  const [applicationToDelete, setApplicationToDelete] = useState(null);
  const [deletingApplicationId, setDeletingApplicationId] = useState(null);
  const [applicationsLoading, setApplicationsLoading] = useState(true);
  const [applicationsError, setApplicationsError] = useState("");
  const [applicationsRevision, setApplicationsRevision] = useState(0);
  const [view, setView] = useState("applications");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [sortNewest, setSortNewest] = useState(false);
  const [toast, setToast] = useState("");
  const dialogRef = useRef(null);
  const workspaceDialogRef = useRef(null);
  const applicationNameDialogRef = useRef(null);
  const applicationDeleteDialogRef = useRef(null);
  const currentWorkspace = workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const isApplications = view === "applications";
  const isApplicationTransfer = view === "importer" || view === "exporter";
  const viewTitle = isApplications ? "Applications" : view === "importer" ? "Importer" : view === "exporter" ? "Exporter" : "Access Groups";
  const data = isApplications ? applications : groups;
  const activeCount = applications.filter((item) => item.status === "Active").length;
  const filteredItems = data.filter((item) => {
    const searchable = isApplications ? [item.name, item.owner, item.category, item.status] : [item.name, item.owner, item.description];
    return searchable.some((value) => value.toLowerCase().includes(query.trim().toLowerCase())) && (filter === "all" || (isApplications ? item.status.toLowerCase() === filter : item.members >= Number(filter)));
  });
  const visibleItems = sortNewest ? [...filteredItems].reverse() : filteredItems;
  const headings = isApplications ? ["Application", "Category", "Status", "Members", "Last updated"] : ["Group", "Owner", "Members", "Applications", "Last updated"];

  useEffect(() => {
    let active = true;
    fetch("/api/workspaces")
      .then(async (response) => {
        if (!response.ok) throw new Error("Unable to load workspaces.");
        return response.json();
      })
      .then((items) => {
        if (!active) return;
        setWorkspaces(items);
        const savedId = Number(window.localStorage.getItem("decision-engine-workspace"));
        setWorkspaceId(items.some((item) => item.id === savedId) ? savedId : items[0]?.id ?? null);
      })
      .catch(() => {
        if (active) setApplicationsError("Workspaces could not be loaded. Check that the API server is running.");
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (workspaceId) window.localStorage.setItem("decision-engine-workspace", String(workspaceId));
  }, [workspaceId]);

  useEffect(() => {
    if (workspaceDialogOpen && !workspaceDialogRef.current?.open) workspaceDialogRef.current?.showModal();
  }, [workspaceDialogOpen, workspaceMode, currentWorkspace?.id]);

  useEffect(() => {
    if (renamingApplication && !applicationNameDialogRef.current?.open) applicationNameDialogRef.current?.showModal();
  }, [renamingApplication]);

  useEffect(() => {
    if (!workspaceId) return undefined;
    let active = true;
    setApplicationsLoading(true);
    setApplicationsError("");
    fetch(`/api/applications?workspaceId=${workspaceId}`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Unable to load applications from the database.");
        return response.json();
      })
      .then((items) => {
        if (active) setApplications(items);
      })
      .catch(() => {
        if (active) setApplicationsError("Applications could not be loaded. Check that the API server is running.");
      })
      .finally(() => {
        if (active) setApplicationsLoading(false);
      });
    return () => { active = false; };
  }, [workspaceId, applicationsRevision]);

  useEffect(() => {
    if (!toast) return undefined;
    const timeout = window.setTimeout(() => setToast(""), 2800);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  function changeView(nextView) {
    setView(nextView);
    setQuery("");
    setFilter("all");
  }

  function openWorkspaceDialog(mode) {
    setWorkspaceMode(mode);
    setWorkspaceDialogOpen(true);
  }

  async function saveWorkspace(value) {
    const name = value.trim();
    const editing = workspaceMode === "rename" && currentWorkspace;
    try {
      const response = await fetch(editing ? `/api/workspaces/${currentWorkspace.id}` : "/api/workspaces", {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Workspace could not be saved.");
      setWorkspaces((items) => editing ? items.map((workspace) => workspace.id === result.id ? result : workspace) : [...items, result]);
      if (!editing) setWorkspaceId(result.id);
      setToast(editing ? "Workspace name updated." : "Workspace created.");
      return true;
    } catch (error) {
      setToast(error.message);
      return false;
    }
  }

  async function createItem(values) {
    const name = values.name.trim();
    if (isApplications) {
      try {
        const response = await fetch("/api/applications", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, category: values.category, status: values.status, workspaceId }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Unable to save application.");
        setApplications((items) => [...items, result]);
      } catch (error) {
        setToast(error.message);
        return false;
      }
      setToast(`${name} added to Applications`);
    } else {
      setGroups((items) => [{ name, owner: values.owner.trim(), description: values.description.trim() || "No description", members: 0, applications: 0, updated: "Just now", color: "green" }, ...items]);
      setToast(`${name} access group created`);
    }
    setQuery("");
    setFilter("all");
    return true;
  }

  async function changeApplicationStatus(item) {
    const status = item.status === "Active" ? "Pending" : "Active";
    try {
      const response = await fetch(`/api/applications/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Unable to update application status.");
      setApplications((items) => items.map((application) => application.id === result.id ? result : application));
      setToast(`${item.name} marked ${status.toLowerCase()}`);
    } catch (error) {
      setToast(error.message);
    }
  }

  async function saveApplicationName(application, value) {
    const name = value.trim();
    try {
      const response = await fetch(`/api/applications/${application.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Application name could not be saved.");
      setApplications((items) => items.map((item) => item.id === result.id ? result : item));
      setRenamingApplication(null);
      setToast("Application name updated.");
      return true;
    } catch (error) {
      setToast(error.message);
      return false;
    }
  }

  function requestApplicationDeletion(application) {
    setApplicationToDelete(application);
    applicationDeleteDialogRef.current?.showModal();
  }

  async function deleteApplication() {
    const application = applicationToDelete;
    if (!application) return;
    setDeletingApplicationId(application.id);
    try {
      const response = await fetch(`/api/applications/${application.id}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Application could not be deleted.");
      setApplications((items) => items.filter((item) => item.id !== application.id));
      setToast(`${application.name} and its data were deleted.`);
    } catch (error) {
      setToast(error.message);
    } finally {
      setDeletingApplicationId(null);
      applicationDeleteDialogRef.current?.close();
    }
  }

  return <div className="shell">
    <Sidebar view={view} setView={changeView} applicationCount={applications.length} groupCount={groups.length} workspaces={workspaces} workspaceId={workspaceId} onSelectWorkspace={(id) => { if (id !== workspaceId) { setApplications([]); setApplicationsLoading(true); } setWorkspaceId(id); setQuery(""); setFilter("all"); }} onAddWorkspace={() => openWorkspaceDialog("create")} onRenameWorkspace={() => openWorkspaceDialog("rename")} />
    <main className="main">
      <header className="topbar"><div className="breadcrumbs"><span>{currentWorkspace?.name ?? "Workspace"}</span><span>/</span><strong>{viewTitle}</strong></div><div className="top-actions"><span className="environment"><span className="environment-dot" />All systems normal</span><button className="icon-button" type="button" aria-label="Notifications" title="Notifications"><Icon name="notification" /></button></div></header>
      <section className="content" aria-labelledby="page-title">
        {isApplicationTransfer ? <RuleImporter key={`${view}-${workspaceId}`} operation={view === "importer" ? "import" : "export"} applications={applications} workspaceId={workspaceId} workspaceName={currentWorkspace?.name} loading={applicationsLoading} applicationsError={applicationsError} onImported={() => setApplicationsRevision((value) => value + 1)} /> : <>
        <div className="page-heading"><div><div className="eyebrow">Workspace settings</div><h1 id="page-title">{isApplications ? "Applications" : "Access Groups"}</h1><p className="subtitle">{isApplications ? "Manage connected apps and their access to your workspace." : "Organize people and control what they can access."}</p></div><button className="button-primary" type="button" onClick={() => dialogRef.current?.showModal()}><Icon name="add" size={15} />{isApplications ? "Add application" : "Create group"}</button></div>
        {isApplications && <div className="stats"><div className="stat"><div className="stat-label">Connected applications</div><div className="stat-row"><span className="stat-value">{String(applications.length).padStart(2, "0")}</span><span className="stat-note good">All up to date</span></div></div><div className="stat"><div className="stat-label">Active this month</div><div className="stat-row"><span className="stat-value">{String(activeCount).padStart(2, "0")}</span><span className="stat-note">of {String(applications.length).padStart(2, "0")} applications</span></div></div><div className="stat"><div className="stat-label">Pending review</div><div className="stat-row"><span className="stat-value">{String(applications.length - activeCount).padStart(2, "0")}</span><span className="stat-note">Needs your attention</span></div></div></div>}
        <div className="toolbar"><label className="search"><Icon name="search" size={15} /><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={`Search ${isApplications ? "applications" : "access groups"}...`} aria-label={`Search ${isApplications ? "applications" : "access groups"}`} /></label><div className="toolbar-actions"><label className="button-secondary filter-control"><Icon name="filter" size={14} /><select aria-label="Filter results" value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">Filter</option>{isApplications ? <><option value="active">Active</option><option value="pending">Pending</option></> : <option value="5">5+ members</option>}</select></label><button className="button-secondary" type="button" aria-pressed={sortNewest} onClick={() => { setSortNewest((value) => !value); setToast(sortNewest ? "Sort order reset" : "Sorted by recent activity"); }}><Icon name="sort" size={14} />Sort</button></div></div>
        {isApplications && applicationsError && <p className="load-error" role="alert">{applicationsError}</p>}
        <div className="table-wrap"><table><thead><tr>{headings.map((heading) => <th key={heading}>{heading}</th>)}<th><span className="visually-hidden">Actions</span></th></tr></thead><tbody>{isApplications && applicationsLoading ? <tr><td colSpan="6"><div className="empty-state">Loading applications...</div></td></tr> : visibleItems.length ? visibleItems.map((item) => isApplications ? <ApplicationRow key={item.id} item={item} onRename={setRenamingApplication} onDelete={requestApplicationDeletion} deleting={deletingApplicationId === item.id} onStatusChange={changeApplicationStatus} onOpen={(id) => window.location.assign(`/?applicationId=${id}`)} /> : <GroupRow key={item.name} item={item} onMore={(name) => setToast(`Actions for ${name} are ready`)} />) : <tr><td colSpan="6"><div className="empty-state">No {isApplications ? "applications" : "access groups"} match your search.</div></td></tr>}</tbody></table><div className="table-footer"><span>Showing {visibleItems.length} of {data.length} {isApplications ? "applications" : "groups"}</span><div className="pagination"><button className="page-button" type="button" aria-label="Previous page" disabled>‹</button><button className="page-button current" type="button" aria-current="page">1</button><button className="page-button" type="button" aria-label="Next page" disabled>›</button></div></div></div>
        </>}
      </section>
    </main>
    <CreateDialog dialogRef={dialogRef} view={view} onCreate={createItem} />
    <WorkspaceDialog dialogRef={workspaceDialogRef} mode={workspaceMode} workspace={currentWorkspace} onSave={saveWorkspace} onClose={() => setWorkspaceDialogOpen(false)} />
    <RenameApplicationDialog dialogRef={applicationNameDialogRef} application={renamingApplication} onSave={saveApplicationName} onClose={() => setRenamingApplication(null)} />
    <DeleteApplicationDialog dialogRef={applicationDeleteDialogRef} application={applicationToDelete} onConfirm={deleteApplication} onClose={() => setApplicationToDelete(null)} deleting={deletingApplicationId !== null} />
    {toast && <div className="toast" role="status"><Icon name="check" size={16} />{toast}</div>}
  </div>;
}

export default function App() {
  const applicationId = new URLSearchParams(window.location.search).get("applicationId");
  if (applicationId && /^\d+$/.test(applicationId)) return <Suspense fallback={<main className="workspace-state">Loading application workspace...</main>}><ApplicationWorkspace applicationId={applicationId} /></Suspense>;
  return <ApplicationsDashboard />;
}