import { articleOf } from './article'

test.each([['Webshop', 'a'], ['Office', 'az'], ['\u00d6ko', 'az'], ['"Offers"', 'az'], ['5 shops', 'az'], ['1 shop', 'az'], ['1200 shops', 'az'], ['10 shops', 'a'], ['2027', 'a'], ['', 'a']])('%s', (name, article) => {
  expect(articleOf(name)).toBe(article)
})
