export const managerSessionId = (project: string): string =>
  `manager-${[...project].map((c) => (/[A-Za-z0-9]/.test(c) ? c.toLowerCase() : "-")).join("")}`;
