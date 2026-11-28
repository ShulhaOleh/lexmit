import assert from 'node:assert/strict'
import test from 'node:test'
import { LEGEND_STATES, renderLegendSvg } from './svg.mts'

const LEGEND_COLORS = {
    accepted: '#2DA44E',
    review: '#D4A72C',
    missing: '#C94A4A',
}

test('legend swatches are canonical solid, secure, and newline-stable SVGs', () => {
    assert.deepEqual([...LEGEND_STATES].sort(), ['accepted', 'missing', 'review'])
    for (const [name, color] of Object.entries(LEGEND_COLORS)) {
        const svg = renderLegendSvg(name as (typeof LEGEND_STATES)[number])
        assert.match(svg, new RegExp(`fill="${color}"`, 'u'))
        assert.match(svg, /^<svg [^>]+><rect [^>]+\/><\/svg>\n$/u)
        assert.doesNotMatch(
            svg,
            /#E36300|pattern|gradient|<text|script|foreignObject|href=|src=|on\w+=|animation/u
        )
        assert.doesNotMatch(svg, /\r/u)
    }
})

// Projects that copied the shipped swatches by hand must see no change when the bot takes over.
test('generated swatches match the files lexmit used to ship', () => {
    for (const [state, color] of Object.entries(LEGEND_COLORS)) {
        assert.equal(
            renderLegendSvg(state as (typeof LEGEND_STATES)[number]),
            `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><rect width="12" height="12" fill="${color}"/></svg>\n`
        )
    }
})
