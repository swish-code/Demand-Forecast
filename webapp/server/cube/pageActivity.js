let active = 0
const waiters = []

export function pageStarted() { active++ }

export function pageFinished() {
  active--
  if (active <= 0) {
    while (waiters.length) waiters.shift()()
  }
}

export async function yieldToPages() {
  if (active <= 0) return
  console.log(`  [outbound] pausing — ${active} page request(s) in flight`)
  await new Promise(resolve => waiters.push(resolve))
  console.log('  [outbound] resuming')
}
