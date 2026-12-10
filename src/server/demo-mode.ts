export function demoEnabled(env: NodeJS.ProcessEnv) {
  return env.LANTERN_DEMO === 'true'
}

export function signupAllowed(env: NodeJS.ProcessEnv) {
  return (
    env.LANTERN_ALLOW_SIGNUP === 'true' ||
    (demoEnabled(env) && env.LANTERN_ALLOW_SIGNUP !== 'false')
  )
}
