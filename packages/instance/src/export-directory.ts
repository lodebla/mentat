/**
 * F22: where web and worker keep the personal export archives. Both processes must see the same directory (a shared volume in compose);
 * it holds nothing but `<exportId>.zip` files, erased when their link expires.
 */
export function exportDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.MENTAT_EXPORT_DIR?.trim() || '/var/lib/mentat/exports';
}
