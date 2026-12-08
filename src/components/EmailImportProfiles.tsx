import { useCallback, useEffect, useMemo, useState } from 'react';
import Papa from 'papaparse';
import { supabase } from '@/integrations/supabase/client';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import { FileSpreadsheet, Pencil, Plus, Trash2, X } from 'lucide-react';
import { guessColumn } from '@/lib/normalize';
import {
  applyColumnMap,
  autoColumnFor,
  detectHeaderRow,
  fieldsFor,
  gridToRows,
  headerNames,
  mappedColumns,
  matchesFilenamePattern,
  normalizeRouteValue,
  routingMode,
  type ColumnMap,
  type EmailImportProfile,
  type Grid,
  type ImportField,
  type ImportTarget,
  type RoutingMode,
} from '@/lib/emailImport';

/** A dealership allowed to receive files from a sender domain (one api_credentials row). */
export interface EmailDealership {
  sender_domain: string;
  organization_id: string;
  name: string;
  location_label: string | null;
}

// email_import_profiles isn't in the generated types.ts yet (CLAUDE.md:
// don't hand-edit it) — same cast workaround as the api_credentials
// sender_domain code in Integrations.tsx.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const profilesTable = () => (supabase.from as any)('email_import_profiles');

const AUTO = '__auto__';
const PREVIEW_ROWS = 12;

interface Draft {
  id: string | null;
  sender_domain: string;
  name: string;
  filename_pattern: string;
  target_table: ImportTarget;
  /** '' = detect automatically */
  header_row: string;
  /** field key -> columns in priority order; '' entries are unfilled pickers */
  column_map: Record<string, string[]>;
  is_active: boolean;
  routing: RoutingMode;
  /** routing 'fixed' */
  organization_id: string;
  /** routing 'by_value': store name in the file -> organization id */
  location_values: { value: string; organization_id: string }[];
}

function toDraft(p: EmailImportProfile | null, domain: string): Draft {
  const map: Record<string, string[]> = {};
  if (p) for (const k of Object.keys(p.column_map ?? {})) map[k] = mappedColumns(p.column_map, k);
  return {
    id: p?.id ?? null,
    sender_domain: p?.sender_domain ?? domain,
    name: p?.name ?? '',
    filename_pattern: p?.filename_pattern ?? '',
    target_table: p?.target_table ?? 'leads',
    header_row: p?.header_row ? String(p.header_row) : '',
    column_map: map,
    is_active: p?.is_active ?? true,
    routing: routingMode(p),
    organization_id: p?.organization_id ?? '',
    location_values: Object.entries(p?.location_values ?? {}).map(([value, organization_id]) => ({ value, organization_id })),
  };
}

function cleanMap(map: Record<string, string[]>): ColumnMap {
  const out: ColumnMap = {};
  for (const [k, cols] of Object.entries(map)) {
    const list = cols.map(c => c.trim()).filter(Boolean);
    if (list.length === 1) out[k] = list[0];
    else if (list.length > 1) out[k] = list;
  }
  return out;
}

function cellText(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return v.toLocaleString('en-US');
  return String(v);
}

async function readSampleGrid(file: File): Promise<Grid> {
  if (/\.csv$/i.test(file.name)) {
    const raw = await file.text();
    const text = raw.startsWith(String.fromCharCode(0xfeff)) ? raw.slice(1) : raw;
    return Papa.parse<unknown[]>(text, { header: false, skipEmptyLines: false }).data;
  }
  // Loaded on demand so the spreadsheet library isn't in every page's bundle.
  // Same options as parseAttachmentGrid in api/inbound-email/dms.ts, so row
  // numbers here match what the importer sees.
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, blankrows: true, range: 0 });
}

/** Columns to pre-fill for a field the importer wouldn't find on its own. */
function suggestColumns(headers: string[], field: ImportField): string[] {
  if (field.key === 'phone') {
    const rank = (h: string) => (/cell|mobile/i.test(h) ? 0 : /home/i.test(h) ? 1 : 2);
    return headers.filter(h => /phone|cell|mobile/i.test(h)).sort((a, b) => rank(a) - rank(b));
  }
  if (autoColumnFor(headers, field)) return [];
  const g = guessColumn(headers, [field.label.replace(/\(.*\)/, '').trim(), ...field.aliases.map(a => a.replace(/_/g, ' '))]);
  return g ? [g] : [];
}

export default function EmailImportProfiles({ dealerships }: { dealerships: EmailDealership[] }) {
  const domains = useMemo(() => [...new Set(dealerships.map(d => d.sender_domain))], [dealerships]);
  const dealershipName = (orgId: string) => dealerships.find(d => d.organization_id === orgId)?.name ?? 'Unknown dealership';
  const [profiles, setProfiles] = useState<EmailImportProfile[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [sample, setSample] = useState<{ name: string; grid: Grid } | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await profilesTable().select('*').order('sender_domain').order('name');
    if (error) {
      setLoadError(error.message);
      return;
    }
    setLoadError(null);
    setProfiles((data ?? []) as EmailImportProfile[]);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openEditor = (p: EmailImportProfile | null) => {
    setSample(null);
    setDraft(toDraft(p, domains[0] ?? ''));
  };

  const patch = (changes: Partial<Draft>) => setDraft(d => (d ? { ...d, ...changes } : d));
  const setColumns = (key: string, cols: string[]) =>
    setDraft(d => (d ? { ...d, column_map: { ...d.column_map, [key]: cols } } : d));

  const fields = draft ? fieldsFor(draft.target_table) : [];
  const mapForPreview = draft ? cleanMap(draft.column_map) : {};

  // 0-based header index used for the preview: the typed row, else what the
  // importer would detect.
  const headerIndex = useMemo(() => {
    if (!sample || !draft) return null;
    const n = parseInt(draft.header_row, 10);
    return n >= 1 ? n - 1 : detectHeaderRow(sample.grid, draft.target_table, mapForPreview);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sample, draft?.header_row, draft?.target_table, JSON.stringify(mapForPreview)]);

  const headers = sample && headerIndex != null ? headerNames(sample.grid[headerIndex] ?? []) : [];
  const firstRow = useMemo(() => {
    if (!sample || headerIndex == null || !draft) return null;
    const raw = gridToRows(sample.grid, headerIndex)[0];
    return raw ? applyColumnMap(raw, draft.target_table, mapForPreview) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sample, headerIndex, draft?.target_table, JSON.stringify(mapForPreview)]);

  const onSample = async (file: File | null) => {
    if (!file || !draft) return;
    try {
      const grid = await readSampleGrid(file);
      setSample({ name: file.name, grid });
      const idx = detectHeaderRow(grid, draft.target_table, cleanMap(draft.column_map));
      const hdrs = headerNames(grid[idx] ?? []);
      // Pre-fill only what's empty, so re-uploading never overwrites choices.
      const map = { ...draft.column_map };
      for (const f of fieldsFor(draft.target_table)) {
        if ((map[f.key] ?? []).some(Boolean)) continue;
        const s = suggestColumns(hdrs, f);
        if (s.length) map[f.key] = s;
      }
      patch({
        column_map: map,
        header_row: draft.header_row || String(idx + 1),
        filename_pattern: draft.filename_pattern || file.name.replace(/[-_ ]*[\d() ]*\.(csv|xlsx?|xls)$/i, ''),
        name: draft.name || file.name.replace(/[-_ ]*[\d() ]*\.(csv|xlsx?|xls)$/i, '').replace(/_/g, ' '),
      });
    } catch (e) {
      toast.error('Could not read that file: ' + (e as Error).message);
    }
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.sender_domain) return toast.error('Pick a sender domain');
    if (!draft.name.trim()) return toast.error('Name is required');
    if (!draft.filename_pattern.trim()) return toast.error('File name pattern is required');
    const domainDealers = dealerships.filter(d => d.sender_domain === draft.sender_domain);
    const routeValues = draft.location_values
      .map(v => ({ value: v.value.trim(), organization_id: v.organization_id }))
      .filter(v => v.value);
    if (draft.routing === 'fixed' && !domainDealers.some(d => d.organization_id === draft.organization_id)) {
      return toast.error('Pick the dealership these rows go to');
    }
    if (draft.routing === 'by_value') {
      if (!mappedColumns(cleanMap(draft.column_map), 'location').length) return toast.error('Pick the column that names the store');
      if (routeValues.length === 0) return toast.error('Add at least one store name and its dealership');
      if (routeValues.some(v => !domainDealers.some(d => d.organization_id === v.organization_id))) {
        return toast.error('Pick a dealership for every store name');
      }
      const seen = new Set<string>();
      for (const v of routeValues) {
        const k = normalizeRouteValue(v.value);
        if (seen.has(k)) return toast.error(`"${v.value}" is listed twice`);
        seen.add(k);
      }
    }
    const headerRow = draft.header_row.trim() ? parseInt(draft.header_row, 10) : null;
    if (headerRow != null && !(headerRow >= 1 && headerRow <= 100)) return toast.error('Header row must be 1–100, or blank to detect it');
    const row = {
      sender_domain: draft.sender_domain,
      name: draft.name.trim(),
      filename_pattern: draft.filename_pattern.trim(),
      target_table: draft.target_table,
      header_row: headerRow,
      column_map: cleanMap(draft.column_map),
      is_active: draft.is_active,
      organization_id: draft.routing === 'fixed' ? draft.organization_id : null,
      location_values: draft.routing === 'by_value'
        ? Object.fromEntries(routeValues.map(v => [v.value, v.organization_id]))
        : {},
    };
    setSaving(true);
    const { error } = draft.id
      ? await profilesTable().update(row).eq('id', draft.id)
      : await profilesTable().insert(row);
    setSaving(false);
    if (error) {
      return toast.error(
        error.code === '23505'
          ? `@${draft.sender_domain} already has a profile with that file name pattern`
          : 'Failed to save import profile: ' + error.message,
      );
    }
    toast.success('Import profile saved');
    setDraft(null);
    load();
  };

  const toggleActive = async (p: EmailImportProfile) => {
    const { error } = await profilesTable().update({ is_active: !p.is_active }).eq('id', p.id);
    if (error) return toast.error('Failed to update profile: ' + error.message);
    load();
  };

  const remove = async (p: EmailImportProfile) => {
    if (!confirm(`Delete import profile "${p.name}"? Files matching "${p.filename_pattern}" will go back to the default rules.`)) return;
    const { error } = await profilesTable().delete().eq('id', p.id);
    if (error) return toast.error('Failed to delete profile: ' + error.message);
    load();
  };

  const domainDealers = draft ? dealerships.filter(d => d.sender_domain === draft.sender_domain) : [];
  const storeColumn = draft ? (draft.column_map.location ?? []).find(Boolean) ?? '' : '';
  // Distinct values of the store column in the sample, for one-click setup.
  const sampleStoreValues = useMemo(() => {
    if (!sample || headerIndex == null || !storeColumn) return [];
    const vals = gridToRows(sample.grid, headerIndex).map(r => cellText(r[storeColumn]).trim()).filter(Boolean);
    return [...new Set(vals)];
  }, [sample, headerIndex, storeColumn]);
  const addSampleStores = () => {
    if (!draft) return;
    const have = new Set(draft.location_values.map(v => normalizeRouteValue(v.value)));
    const add = sampleStoreValues.filter(v => !have.has(normalizeRouteValue(v)));
    if (add.length === 0) return toast.info('Every store name in the sample is already listed');
    patch({ location_values: [...draft.location_values.filter(v => v.value.trim()), ...add.map(value => ({ value, organization_id: '' }))] });
  };
  const setStoreValue = (i: number, changes: Partial<{ value: string; organization_id: string }>) =>
    setDraft(d => (d ? { ...d, location_values: d.location_values.map((v, j) => (j === i ? { ...v, ...changes } : v)) } : d));

  const patternMatchesSample = draft && sample && draft.filename_pattern.trim()
    ? matchesFilenamePattern(sample.name, draft.filename_pattern)
    : null;

  return (
    <div className="space-y-3 border-t pt-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">Import profiles</h3>
          <p className="text-xs text-muted-foreground">
            Tell the importer how to read a dealership's file: which file name it comes in as, whether it holds
            leads or sales, which row the column headers are on, and which column fills each field.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => openEditor(null)} disabled={domains.length === 0}>
          <Plus className="mr-1 h-4 w-4" /> New profile
        </Button>
      </div>

      {loadError ? (
        <p className="text-sm text-destructive">Could not load import profiles: {loadError}</p>
      ) : profiles.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No profiles yet — every emailed file uses the default rules.
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>From</TableHead>
              <TableHead>File name</TableHead>
              <TableHead>Imports as</TableHead>
              <TableHead>Dealership</TableHead>
              <TableHead>Header row</TableHead>
              <TableHead>Mapped</TableHead>
              <TableHead>Active</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {profiles.map(p => (
              <TableRow key={p.id}>
                <TableCell className="font-medium">{p.name}</TableCell>
                <TableCell><code className="text-xs">@{p.sender_domain}</code></TableCell>
                <TableCell><code className="text-xs">{p.filename_pattern}</code></TableCell>
                <TableCell><Badge variant="outline">{p.target_table === 'leads' ? 'Leads' : 'Sales'}</Badge></TableCell>
                <TableCell className="text-sm">
                  {routingMode(p) === 'fixed'
                    ? dealershipName(p.organization_id!)
                    : routingMode(p) === 'by_value'
                      ? `By store name (${Object.keys(p.location_values ?? {}).length})`
                      : 'By Location column'}
                </TableCell>
                <TableCell>{p.header_row ?? 'auto'}</TableCell>
                <TableCell>{Object.keys(p.column_map ?? {}).length} fields</TableCell>
                <TableCell><Switch checked={p.is_active} onCheckedChange={() => toggleActive(p)} /></TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="icon" onClick={() => openEditor(p)} aria-label="Edit profile">
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" onClick={() => remove(p)} aria-label="Delete profile">
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <Dialog open={!!draft} onOpenChange={open => { if (!open) setDraft(null); }}>
        <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{draft?.id ? 'Edit import profile' : 'New import profile'}</DialogTitle>
            <DialogDescription>
              Upload a sample of the emailed file to fill this in. The sample is only read in your browser, not saved.
            </DialogDescription>
          </DialogHeader>

          {draft && (
            <div className="space-y-5">
              <div className="space-y-1">
                <Label className="flex items-center gap-2"><FileSpreadsheet className="h-4 w-4" /> Sample file (optional)</Label>
                <Input type="file" accept=".csv,.xls,.xlsx" onChange={e => onSample(e.target.files?.[0] ?? null)} />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>Sender domain</Label>
                  <Select value={draft.sender_domain} onValueChange={v => patch({ sender_domain: v })}>
                    <SelectTrigger><SelectValue placeholder="Pick a domain" /></SelectTrigger>
                    <SelectContent>
                      {[...new Set([draft.sender_domain, ...domains].filter(Boolean))].map(d => (
                        <SelectItem key={d} value={d}>@{d}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Name</Label>
                  <Input value={draft.name} onChange={e => patch({ name: e.target.value })} placeholder="Unsold Details (leads)" />
                </div>
                <div className="space-y-1">
                  <Label>File name pattern</Label>
                  <Input
                    value={draft.filename_pattern}
                    onChange={e => patch({ filename_pattern: e.target.value })}
                    placeholder="Dealership_Unsold_Details"
                  />
                  <p className="text-xs text-muted-foreground">
                    Plain text = the file name contains it (any date or "(2)" after it is fine). Use * and ? for an exact
                    pattern, e.g. <code>Dealership_Unsold_Details*.xls</code>. Not case-sensitive.
                  </p>
                  {patternMatchesSample != null && (
                    <p className={`text-xs ${patternMatchesSample ? 'text-green-600' : 'text-destructive'}`}>
                      {patternMatchesSample ? '✓ Matches' : '✗ Does not match'} the sample "{sample?.name}"
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <Label>Imports as</Label>
                  <Select value={draft.target_table} onValueChange={v => patch({ target_table: v as ImportTarget, column_map: {} })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="leads">Leads</SelectItem>
                      <SelectItem value="sales">Sales</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Header row</Label>
                  <Input
                    type="number"
                    min={1}
                    max={100}
                    value={draft.header_row}
                    onChange={e => patch({ header_row: e.target.value })}
                    placeholder="auto-detect"
                  />
                  <p className="text-xs text-muted-foreground">
                    The row number (as Excel shows it) that holds the column names. Rows above it are skipped. Leave blank
                    to detect it. {sample && 'Or click a row in the preview below.'}
                  </p>
                </div>
                <div className="flex items-center gap-2 pt-6">
                  <Switch checked={draft.is_active} onCheckedChange={v => patch({ is_active: v })} id="profile-active" />
                  <Label htmlFor="profile-active">Active</Label>
                </div>
              </div>

              <div className="space-y-2 rounded border p-3">
                <Label>Which dealership do the rows go to?</Label>
                {domainDealers.length <= 1 && draft.routing === 'location' ? (
                  <p className="text-xs text-muted-foreground">
                    Only {domainDealers[0]?.name ?? 'one dealership'} receives files from @{draft.sender_domain || '…'}, so
                    every row goes there.
                  </p>
                ) : (
                  <>
                    <Select value={draft.routing} onValueChange={v => patch({ routing: v as RoutingMode })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="by_value">Match a store name in the file to a dealership</SelectItem>
                        <SelectItem value="fixed">All rows go to one dealership</SelectItem>
                        <SelectItem value="location">Use the Location column (location numbers)</SelectItem>
                      </SelectContent>
                    </Select>

                    {draft.routing === 'fixed' && (
                      <Select value={draft.organization_id || undefined} onValueChange={v => patch({ organization_id: v })}>
                        <SelectTrigger><SelectValue placeholder="Pick a dealership" /></SelectTrigger>
                        <SelectContent>
                          {domainDealers.map(d => (
                            <SelectItem key={d.organization_id} value={d.organization_id}>
                              {d.name}{d.location_label ? ` (${d.location_label})` : ''}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}

                    {draft.routing === 'location' && (
                      <p className="text-xs text-muted-foreground">
                        Each row's Location column must equal one of:{' '}
                        {domainDealers.map(d => `${d.location_label ?? '(none)'} = ${d.name}`).join(', ')}.
                      </p>
                    )}

                    {draft.routing === 'by_value' && (
                      <div className="space-y-2">
                        <div className="space-y-1">
                          <Label className="text-xs">Column that names the store</Label>
                          {headers.length ? (
                            <Select
                              value={storeColumn || undefined}
                              onValueChange={v => setColumns('location', [v])}
                            >
                              <SelectTrigger className="h-8"><SelectValue placeholder="Pick a column, e.g. Company" /></SelectTrigger>
                              <SelectContent>
                                {[...new Set([...headers, storeColumn].filter(Boolean))].map(h => (
                                  <SelectItem key={h} value={h}>{h}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Input
                              className="h-8"
                              value={storeColumn}
                              placeholder="Column header, e.g. Company"
                              onChange={e => setColumns('location', [e.target.value])}
                            />
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Rows whose value matches a store name below go to that dealership (capital letters and extra
                          spaces don't matter). A location number (e.g. 4003) also works. Rows that match nothing are
                          not imported and are listed as errors in the result email and Import Logs. When a new store
                          starts sending this report, add a line here.
                        </p>
                        {draft.location_values.map((v, i) => (
                          <div key={i} className="flex items-center gap-2">
                            <Input
                              className="h-8"
                              value={v.value}
                              placeholder="Store name exactly as in the file"
                              onChange={e => setStoreValue(i, { value: e.target.value })}
                            />
                            <span className="text-muted-foreground">→</span>
                            <Select value={v.organization_id || undefined} onValueChange={org => setStoreValue(i, { organization_id: org })}>
                              <SelectTrigger className="h-8"><SelectValue placeholder="Dealership" /></SelectTrigger>
                              <SelectContent>
                                {domainDealers.map(d => (
                                  <SelectItem key={d.organization_id} value={d.organization_id}>
                                    {d.name}{d.location_label ? ` (${d.location_label})` : ''}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 shrink-0"
                              aria-label="Remove store"
                              onClick={() => patch({ location_values: draft.location_values.filter((_, j) => j !== i) })}
                            >
                              <X className="h-3 w-3" />
                            </Button>
                          </div>
                        ))}
                        <div className="flex gap-3">
                          <button
                            type="button"
                            className="text-xs text-primary hover:underline"
                            onClick={() => patch({ location_values: [...draft.location_values, { value: '', organization_id: '' }] })}
                          >
                            + add store
                          </button>
                          {sampleStoreValues.length > 0 && (
                            <button type="button" className="text-xs text-primary hover:underline" onClick={addSampleStores}>
                              + add store names found in the sample ({sampleStoreValues.join(', ')})
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>

              {sample && (
                <div className="space-y-1">
                  <Label>Preview — first {PREVIEW_ROWS} rows of {sample.name}</Label>
                  <div className="max-h-64 overflow-auto rounded border">
                    <table className="w-full text-xs">
                      <tbody>
                        {sample.grid.slice(0, PREVIEW_ROWS).map((r, i) => (
                          <tr
                            key={i}
                            onClick={() => patch({ header_row: String(i + 1) })}
                            className={`cursor-pointer border-b hover:bg-muted ${i === headerIndex ? 'bg-primary/10 font-semibold' : i < (headerIndex ?? 0) ? 'text-muted-foreground line-through' : ''}`}
                          >
                            <td className="sticky left-0 bg-background px-2 py-1 text-muted-foreground">{i + 1}</td>
                            {(r ?? []).slice(0, 20).map((c, j) => (
                              <td key={j} className="max-w-[12rem] truncate whitespace-nowrap px-2 py-1">{cellText(c)}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <Label>Column mapping</Label>
                <p className="text-xs text-muted-foreground">
                  "Automatic" uses a column with a standard name (e.g. "Email Address", "VIN") if the file has one. Add a
                  fallback to use another column when the first is blank (e.g. Cell Phone, then Home Phone).
                </p>
                <div className="rounded border">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/50 text-xs text-muted-foreground">
                      <tr>
                        <th className="px-2 py-1 text-left font-medium">Field</th>
                        <th className="px-2 py-1 text-left font-medium">Column(s) in file</th>
                        {firstRow && <th className="px-2 py-1 text-left font-medium">First row value</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {fields.map(f => {
                        const cols = draft.column_map[f.key] ?? [];
                        const auto = headers.length ? autoColumnFor(headers, f) : null;
                        const shown = cols.length ? cols : [''];
                        const value = firstRow ? f.aliases.map(a => firstRow[a]).find(v => cellText(v).trim() !== '') : undefined;
                        return (
                          <tr key={f.key} className="border-t align-top">
                            <td className="px-2 py-1.5">{f.label}</td>
                            <td className="space-y-1 px-2 py-1.5">
                              {shown.map((col, i) => (
                                <div key={i} className="flex items-center gap-1">
                                  {i > 0 && <span className="text-xs text-muted-foreground">else</span>}
                                  {headers.length ? (
                                    <Select
                                      value={col || AUTO}
                                      onValueChange={v => {
                                        const next = [...shown];
                                        next[i] = v === AUTO ? '' : v;
                                        setColumns(f.key, next);
                                      }}
                                    >
                                      <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value={AUTO}>
                                          {i > 0 ? '(none)' : auto ? `Automatic — "${auto}"` : 'Automatic — not in this file'}
                                        </SelectItem>
                                        {[...new Set([...headers, ...shown.filter(Boolean)])].map(h => (
                                          <SelectItem key={h} value={h}>{h}</SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  ) : (
                                    <Input
                                      className="h-8"
                                      value={col}
                                      placeholder={i > 0 ? 'fallback column' : 'Automatic'}
                                      onChange={e => {
                                        const next = [...shown];
                                        next[i] = e.target.value;
                                        setColumns(f.key, next);
                                      }}
                                    />
                                  )}
                                  {(i > 0 || col) && (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-8 w-8 shrink-0"
                                      aria-label="Remove column"
                                      onClick={() => setColumns(f.key, shown.filter((_, j) => j !== i))}
                                    >
                                      <X className="h-3 w-3" />
                                    </Button>
                                  )}
                                </div>
                              ))}
                              {shown[0] && (
                                <button
                                  type="button"
                                  className="text-xs text-primary hover:underline"
                                  onClick={() => setColumns(f.key, [...shown, ''])}
                                >
                                  + fallback column
                                </button>
                              )}
                            </td>
                            {firstRow && (
                              <td className="max-w-[14rem] truncate px-2 py-1.5 text-muted-foreground">
                                {value === undefined ? '—' : cellText(value)}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {sample && headers.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Columns not used by any field are skipped:{' '}
                    {headers
                      .filter(h => !fields.some(f => (draft.column_map[f.key] ?? []).includes(h) || (!(draft.column_map[f.key] ?? []).some(Boolean) && autoColumnFor(headers, f) === h)))
                      .join(', ') || 'none'}
                  </p>
                )}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>Cancel</Button>
            <Button onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save profile'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
