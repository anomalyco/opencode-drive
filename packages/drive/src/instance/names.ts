export function validateName(name: string) {
  if (!isValidName(name))
    throw new Error(
      "instance names must contain 1-64 letters, numbers, dots, underscores, or dashes",
    )
  return name
}

export function isValidName(name: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)
}
