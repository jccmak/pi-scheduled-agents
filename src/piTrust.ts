/** Trust for project resources is controlled only by the vault trust setting. */
export function projectTrustArgs(extraArgs: string[], trustVault: boolean): string[] {
	const forbidden = new Set(["--approve", "-a", "--no-approve", "-na", "--"]);
	if (extraArgs.some((arg) => forbidden.has(arg))) throw new Error("Set vault trust using the 'Trust this vault's .pi folder' setting, not Extra arguments.");
	return [trustVault ? "--approve" : "--no-approve", ...extraArgs];
}
