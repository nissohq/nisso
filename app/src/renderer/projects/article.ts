/** The Hungarian article of a name: "az" before a vowel, also of a number as it is said. */
export const articleOf = (name: string): string =>
  /^[^\p{L}\p{N}]*([aeiou]|5|1(?!\d)|1\d{3}(?!\d))/iu.test(name.normalize('NFD')) ? 'az' : 'a'
