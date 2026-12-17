/**
 * Per-scope admission matrix classifying incoming messages as explicit requests, inferred candidates, or ignored.
 * A listed sender who addresses the agent always makes an explicit request (no table cell); an unaddressed message cannot be explicit.
 */
import type { AdmissionCell } from './core/model.ts'

export type { AdmissionCell }
export type Admission = 'explicit' | 'inferred' | 'ignore'
export const ADMISSION_OPTIONS = { listedUnaddressed: ['inferred', 'ignore'], unlistedAddressed: ['explicit', 'inferred', 'ignore'],
  unlistedUnaddressed: ['inferred', 'ignore'] } as const satisfies Record<AdmissionCell, readonly Admission[]>
export type AdmissionRow = { [C in AdmissionCell]?: typeof ADMISSION_OPTIONS[C][number] }
/** Default admission rules (matching pre-table behavior): unaddressed messages from listed senders are inferred candidates; unlisted senders are ignored. */
export const ADMISSION_DEFAULTS: Readonly<Record<AdmissionCell, Admission>> = { listedUnaddressed: 'inferred', unlistedAddressed: 'ignore', unlistedUnaddressed: 'ignore' }
/**
 * Default admission rules per Source, for Sources whose senders are not listed by name. A Source without an entry uses
 * `ADMISSION_DEFAULTS`.
 */
export const SOURCE_ADMISSION_DEFAULTS: Readonly<Record<string, Readonly<Record<AdmissionCell, Admission>>>> = {
  // The desktop panel is used by the people at this computer: a message typed into it is an explicit request whoever sent it.
  desktop: { ...ADMISSION_DEFAULTS, unlistedAddressed: 'explicit' },
}
/** The default admission rule for `cell` on `source`: the Source's own default when it has one, else the general default. */
export function admissionDefault(source: string, cell: AdmissionCell): Admission {
  return SOURCE_ADMISSION_DEFAULTS[source]?.[cell] ?? ADMISSION_DEFAULTS[cell]
}
