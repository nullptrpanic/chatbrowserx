export function qualifiedToolName(name: string, namespace?: string): string {
  return namespace ? `${namespace}.${name}` : name;
}

export function toolNameParts(qualifiedName: string): { name: string; namespace?: string } {
  const separator = qualifiedName.indexOf('.');
  return separator > 0 && separator < qualifiedName.length - 1
    ? { name: qualifiedName.slice(separator + 1), namespace: qualifiedName.slice(0, separator) }
    : { name: qualifiedName };
}
